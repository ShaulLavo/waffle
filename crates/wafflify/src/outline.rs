//! Outlining a normal body, or a split copy's resume body, that is over the body budget.
//!
//! A region is a run of items in one arm whose boundaries have an empty operand stack. It
//! becomes its own function that takes every value of the frame (the function's parameters and
//! locals, as the resume body does) and returns them, so the caller's locals see what the region
//! did. A branch from the region to a label outside it (an *exit*) returns an exit code, and the
//! caller branches to that label itself; returning from the function is the [`Exit::Root`] exit
//! and also returns the function's results. Code 0 means the region ran to its end.
//!
//! In a resume body, a region holding sites is routed into like a construct: the caller's
//! routing branches to its call, and the region function routes again from the site local. A
//! normal body has no routing, so its regions are plain runs. A capture inside it pushes
//! the frame's record (with the function's ID) and returns, and every caller on the way out
//! returns without pushing anything, so the frame still has one record.
//!
//! Selection works on the item sizes measured in the plain resume body. Every region function
//! gets the whole budget, less what it adds besides its items. An arm over the room it has first
//! shrinks each construct too large for a region with its own exits until it fits one, then packs
//! its items greedily into regions. A region whose stub is no smaller than the items it would
//! replace is never cut: it would grow the arm, not shrink it. A shrunk construct may itself sit in a region, so regions nest, and
//! the number of regions grows with the body's size, not its depth.
//!
//! Each region leaves a call stub in its arm that passes and takes back every frame value, so
//! with a wide frame the stubs alone can be over the room. Packing then groups consecutive
//! stubs and items into a region that holds their stubs, and again until the arm fits. A group
//! starts where the first region it holds starts: [`Outline::at`] keeps the regions that start
//! at one item outermost first.

use crate::ir::{Cut, FunctionIr, Item, Kind};
use alloc::collections::BTreeMap;
use alloc::vec;
use alloc::vec::Vec;
use wasmparser::{Operator, ValType};

/// The most parameters or results an engine accepts on a function type (the JS API's limit).
pub const MAX_FUNCTION_VALUES: usize = 1000;
/// Encoded bytes a region function adds besides its items, per value returned on each path.
const BYTES_PER_VALUE: usize = 3;
/// Encoded bytes a region function adds besides its items and its values.
const REGION_BYTES: usize = 256;
/// Encoded bytes a region's call takes in its caller besides the values it passes and takes
/// back, and per exit it dispatches.
const CALL_BYTES: usize = 32;
const BYTES_PER_EXIT: usize = 4;
/// How many nested constructs selection shrinks through before it packs the arm it is in, so
/// deeply nested input can't exhaust the native stack.
const MAX_FIT_DEPTH: u32 = 64;
/// Encoded bytes a region function adds per site inside it, routing into it again.
const BYTES_PER_SITE: usize = 4;

/// A label outside a region that a branch inside it targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Exit {
    /// The function's own label: a return.
    Root,
    /// A construct's label.
    Node(u32),
}

/// A run of items `start..end` in arm `arm` of `node`, outlined into its own function.
pub struct Region {
    pub node: u32,
    pub arm: u32,
    pub start: u32,
    pub end: u32,
    /// Live sites inside, as (first ID, count).
    pub first_site: u32,
    pub sites: u32,
    /// The labels outside the region that it branches to; exit `k` returns code `k + 1`.
    pub exits: Vec<Exit>,
    /// The input is unreachable after the region.
    pub ends_unreachable: bool,
}

impl Region {
    /// The region function's results: the function's results when it can return, every value
    /// of the frame, then the exit code when it has exits.
    pub fn results(&self, values: &[ValType], returns: &[ValType]) -> Vec<ValType> {
        let mut results = Vec::new();
        if self.exits.contains(&Exit::Root) {
            results.extend_from_slice(returns);
        }
        results.extend_from_slice(values);
        if !self.exits.is_empty() {
            results.push(ValType::I32);
        }
        results
    }
}

/// The regions of one resume body.
#[derive(Default)]
pub struct Outline {
    pub regions: Vec<Region>,
    /// The regions by (node, arm, start), outermost first: each holds the next one's stub.
    at: BTreeMap<(u32, u32, u32), Vec<u32>>,
}

impl Outline {
    /// The region that starts at this item and is called from `inside` (the body when `None`):
    /// the outermost one, or the one after `inside` when `inside` starts here too.
    pub fn at(&self, node: u32, arm: u32, item: usize, inside: Option<u32>) -> Option<u32> {
        let chain = self.at.get(&(node, arm, item as u32))?;
        let next = inside
            .and_then(|region| chain.iter().position(|&held| held == region))
            .map_or(0, |position| position + 1);
        chain.get(next).copied()
    }

    /// Adds a region. A group is added after the regions it holds, so it goes first.
    fn push(&mut self, region: Region) {
        let key = (region.node, region.arm, region.start);
        let chain = self.at.entry(key).or_default();
        chain.insert(0, self.regions.len() as u32);
        self.regions.push(region);
    }
}

/// Byte offsets the plain normal or resume body recorded: each item's start, and each arm's start
/// and end. They are offsets in the body once instrumented, so an item's size includes what
/// instrumentation adds to it.
pub struct Measure {
    pub items: Vec<Vec<Vec<u32>>>,
    pub arms: Vec<Vec<(u32, u32)>>,
}

impl Measure {
    pub fn new(ir: &FunctionIr<'_>) -> Measure {
        Measure {
            items: ir
                .nodes
                .iter()
                .map(|node| {
                    node.arms
                        .iter()
                        .map(|arm| vec![0; arm.items.len()])
                        .collect()
                })
                .collect(),
            arms: ir
                .nodes
                .iter()
                .map(|node| vec![(0, 0); node.arms.len()])
                .collect(),
        }
    }

    fn item(&self, node: usize, arm: usize, item: usize) -> usize {
        let starts = &self.items[node][arm];
        let end = starts
            .get(item + 1)
            .copied()
            .unwrap_or(self.arms[node][arm].1);
        end.saturating_sub(starts[item]) as usize
    }

    fn arm(&self, node: usize, arm: usize) -> usize {
        let (start, end) = self.arms[node][arm];
        end.saturating_sub(start) as usize
    }

    /// Whether the offsets describe one body of `len` bytes: each arm runs forward, inside the
    /// body, after the arm before it, and inside its construct's item in the parent arm.
    pub fn nests(&self, ir: &FunctionIr<'_>, len: usize) -> bool {
        let position = positions(ir);
        ir.nodes.iter().enumerate().all(|(node, data)| {
            let arms = &self.arms[node];
            let ordered = arms.windows(2).all(|pair| pair[0].1 <= pair[1].0);
            let forward = arms
                .iter()
                .all(|&(start, end)| start <= end && end as usize <= len);
            let Some((parent, arm)) = data.parent else {
                return ordered && forward;
            };
            let starts = &self.items[parent as usize][arm as usize];
            let at = position[node] as usize;
            let Some(&begin) = starts.get(at) else {
                return false;
            };
            let finish = starts
                .get(at + 1)
                .copied()
                .unwrap_or(self.arms[parent as usize][arm as usize].1);
            let inside = arms
                .iter()
                .all(|&(start, end)| begin <= start && end <= finish);
            ordered && forward && inside
        })
    }
}

/// Items `start..end` of an arm that packing takes as one: an item, or the stub of a region cut
/// from them.
#[derive(Clone, Copy)]
struct Unit {
    start: usize,
    end: usize,
    size: usize,
    sites: u32,
    exits: Exits,
}

/// Where the labels outside an arm that a unit's branches target are in the arm's exit list, as
/// `(start, end)`, or `None` when no region may hold the unit.
type Exits = Option<(u32, u32)>;

/// The exits `exits` names in `list`.
fn listed(list: &[Exit], exits: Exits) -> Option<&[Exit]> {
    exits.map(|(start, end)| &list[start as usize..end as usize])
}

/// What selection needs besides the IR.
pub struct Frame<'f> {
    /// Per node: its body joins its parent arm's check.
    pub merged: &'f [bool],
    /// The frame's values: parameters, locals, the site local and temporaries.
    pub values: usize,
    pub returns: usize,
    /// Encoded bytes of a zero for each value, and for each of the function's results: what a
    /// region function returns on a capture.
    pub zeros: usize,
    pub return_zeros: usize,
}

/// Per node: its item index in its parent arm.
fn positions(ir: &FunctionIr<'_>) -> Vec<u32> {
    let mut position = vec![0u32; ir.nodes.len()];
    let arms = ir.nodes.iter().flat_map(|node| &node.arms);
    for (index, item) in arms.flat_map(|arm| arm.items.iter().enumerate()) {
        let Item::Node(child) = item else {
            continue;
        };
        position[*child as usize] = index as u32;
    }
    position
}

/// Chooses regions so the resume body and every region function come to at most `budget`
/// bytes besides their entries by the measured sizes.
pub fn select(ir: &FunctionIr<'_>, frame: &Frame<'_>, measure: &Measure, budget: usize) -> Outline {
    let position = positions(ir);
    // A region inside a `try_table` body can't be cut out: an exception it throws would unwind
    // into the handler without handing back the locals it wrote.
    let mut shielded = vec![false; ir.nodes.len()];
    for (node, data) in ir.nodes.iter().enumerate() {
        let parent = data
            .parent
            .is_some_and(|(parent, _)| shielded[parent as usize]);
        shielded[node] = parent || data.kind == Kind::TryTable;
    }
    let mut selector = Selector {
        ir,
        frame,
        measure,
        position,
        shielded,
        escapes: escapes(ir),
        budget,
        outline: Outline::default(),
    };
    if frame.values <= MAX_FUNCTION_VALUES {
        selector.fit_arm(0, 0, budget, 0);
    }
    selector.outline
}

struct Selector<'s, 'a> {
    ir: &'s FunctionIr<'a>,
    frame: &'s Frame<'s>,
    measure: &'s Measure,
    /// Per node: its item index in its parent arm.
    position: Vec<u32>,
    /// Per node: it is a `try_table` or inside one, so no region is cut from its arms.
    shielded: Vec<bool>,
    /// Per node: the labels outside it that branches inside it target.
    escapes: Vec<Vec<Exit>>,
    /// The most bytes a region function holds besides its entry.
    budget: usize,
    outline: Outline,
}

impl Selector<'_, '_> {
    /// The most bytes of items a region function with `exits` exits holds under the budget, 0
    /// when its return paths alone are over it. Each of its return paths (its end and each exit)
    /// returns every value, its capture path returns a zero for each, and with a return exit
    /// every path but that one also returns zeros for the function's results.
    fn room(&self, exits: usize, returns: bool) -> usize {
        let paths = exits + 1;
        let values = paths * self.frame.values * BYTES_PER_VALUE + self.frame.zeros;
        let results = if returns {
            paths * self.frame.return_zeros
        } else {
            0
        };
        let overhead = REGION_BYTES + values + results;
        self.budget.saturating_sub(overhead)
    }

    /// The most bytes of items a region with `exits` holds; the most any region holds when no
    /// region may hold them.
    fn exits_room(&self, exits: Option<&[Exit]>) -> usize {
        exits.map_or(self.room(0, false), |exits| {
            self.room(exits.len(), exits.contains(&Exit::Root))
        })
    }

    /// Whether a region with `exits` takes and returns no more values than a function may: the
    /// frame's, an exit code, and the function's results when it can return.
    fn holds_values(&self, exits: &[Exit]) -> bool {
        let code = usize::from(!exits.is_empty());
        let results = if exits.contains(&Exit::Root) {
            self.frame.returns
        } else {
            0
        };
        self.frame.values + code + results <= MAX_FUNCTION_VALUES
    }

    /// The bytes a region's call and the dispatch of its `exits` exits take in its caller.
    fn stub_bytes(&self, exits: usize) -> usize {
        let values = self.frame.values * 2 * BYTES_PER_VALUE;
        let returns = self.frame.returns * 2 * BYTES_PER_VALUE;
        values + returns + CALL_BYTES + BYTES_PER_EXIT * exits
    }

    fn node_size(&self, node: u32) -> usize {
        let Some((parent, arm)) = self.ir.nodes[node as usize].parent else {
            return self.measure.arm(0, 0);
        };
        let position = self.position[node as usize] as usize;
        self.measure.item(parent as usize, arm as usize, position)
    }

    /// Shrinks a construct to about `budget` bytes, giving each arm its share by size.
    fn fit_node(&mut self, node: u32, budget: usize, depth: u32) -> usize {
        let size = self.node_size(node);
        if size <= budget {
            return size;
        }
        let arms = self.ir.nodes[node as usize].arms.len();
        let sizes: Vec<usize> = (0..arms)
            .map(|arm| self.measure.arm(node as usize, arm))
            .collect();
        let total: usize = sizes.iter().sum();
        let mut fitted = size.saturating_sub(total);
        let room = budget.saturating_sub(fitted);
        for (arm, arm_size) in (0..).zip(sizes) {
            let share = (room as u128 * arm_size as u128 / total.max(1) as u128) as usize;
            fitted += self.fit_arm(node, arm, share.max(1), depth);
        }
        fitted
    }

    /// Shrinks an arm to about `budget` bytes: first each construct too large for a region with
    /// its exits (`depth` constructs deep at most), then by packing its items into regions.
    fn fit_arm(&mut self, node: u32, arm: u32, budget: usize, depth: u32) -> usize {
        let (n, a) = (node as usize, arm as usize);
        let total = self.measure.arm(n, a);
        if total <= budget || self.shielded[n] {
            return total;
        }
        let items = &self.ir.nodes[n].arms[a].items;
        let mut sizes: Vec<usize> = (0..items.len())
            .map(|item| self.measure.item(n, a, item))
            .collect();
        let overhead = total.saturating_sub(sizes.iter().sum());
        let (mut list, exits) = self.arm_exits(node, arm);
        let shrinks_children = depth < MAX_FIT_DEPTH;
        for (item, size) in sizes.iter_mut().enumerate() {
            let Item::Node(child) = items[item] else {
                continue;
            };
            let room = self.exits_room(listed(&list, exits[item]));
            if shrinks_children && *size > room {
                *size = self.fit_node(child, room, depth + 1);
            }
        }
        let shrunk = overhead + sizes.iter().sum::<usize>();
        if shrunk <= budget {
            return shrunk;
        }
        let room = budget.saturating_sub(overhead);
        overhead + self.pack(node, arm, (&sizes, &exits), &mut list, room)
    }

    /// Packs an arm's items into regions until they come to at most `room` bytes, then, while
    /// the regions' stubs keep it over, groups at least two stubs and items at a time into a
    /// region that holds them. Returns the items' size afterwards. A stub's exits are added to
    /// the arm's exit `list`.
    fn pack(
        &mut self,
        node: u32,
        arm: u32,
        (sizes, exits): (&[usize], &[Exits]),
        list: &mut Vec<Exit>,
        room: usize,
    ) -> usize {
        let mut units: Vec<Unit> = (0..sizes.len())
            .map(|item| Unit {
                start: item,
                end: item + 1,
                size: sizes[item],
                sites: self.item_sites(node, arm, item).1,
                exits: exits[item],
            })
            .collect();
        let mut fewest = 1;
        loop {
            let (packed, formed) = self.pack_units(node, arm, &units, list, room, fewest);
            let total = packed.iter().map(|unit| unit.size).sum();
            if total <= room || formed == 0 {
                return total;
            }
            units = packed;
            fewest = 2;
        }
    }

    /// One packing pass: regions of at least `fewest` units, each from a cut with an empty stack
    /// to the farthest cut that fits a region, until the units come to at most `room` bytes.
    /// Returns the units afterwards, a region as its stub, and how many regions it cut.
    fn pack_units(
        &mut self,
        node: u32,
        arm: u32,
        units: &[Unit],
        list: &mut Vec<Exit>,
        room: usize,
        fewest: usize,
    ) -> (Vec<Unit>, usize) {
        let mut rest: usize = units.iter().map(|unit| unit.size).sum();
        let mut total = 0;
        let mut packed = Vec::new();
        let mut formed = 0;
        let mut index = 0;
        while index < units.len() && total + rest > room {
            let region = self
                .can_start(node, arm, units[index].start)
                .then(|| self.longest(node, arm, &units[index..], list, fewest))
                .flatten();
            let Some((region, taken)) = region else {
                total += units[index].size;
                rest -= units[index].size;
                packed.push(units[index]);
                index += 1;
                continue;
            };
            let start = list.len() as u32;
            list.extend_from_slice(&region.exits);
            let stub = Unit {
                start: region.start as usize,
                end: region.end as usize,
                size: self.stub_bytes(region.exits.len()),
                sites: region.sites,
                exits: Some((start, list.len() as u32)),
            };
            total += stub.size;
            rest -= units[index..index + taken]
                .iter()
                .map(|unit| unit.size)
                .sum::<usize>();
            packed.push(stub);
            index += taken;
            formed += 1;
            self.outline.push(region);
        }
        packed.extend_from_slice(&units[index..]);
        (packed, formed)
    }

    /// The longest outlinable region of at least `fewest` of `units` from their start within the
    /// room its return paths leave, with how many units it takes. A region's exits are its units'
    /// exits, so a longer region has as many or more and no more room: the scan ends at the first
    /// one over its room, or at a unit no region may hold. When even the shortest that can end is
    /// over its room, a region is that one, and a group is none. A region is cut only when its
    /// stub is smaller than the units it replaces, and never when its return paths alone are over
    /// the budget.
    fn longest(
        &self,
        node: u32,
        arm: u32,
        units: &[Unit],
        list: &[Exit],
        fewest: usize,
    ) -> Option<(Region, usize)> {
        let cuts = &self.ir.nodes[node as usize].arms[arm as usize].cuts;
        let mut exits: Vec<Exit> = Vec::new();
        // The units' bytes in the arm, and in a region function with their sites' routing.
        let mut replaced = 0;
        let mut size = 0;
        let mut longest = None;
        // A shorter region could end: a longer one over its room is not the shortest.
        let mut ended = false;
        let (mut room, mut stub) = (self.room(0, false), self.stub_bytes(0));
        for (taken, unit) in (1..).zip(units) {
            let Some(unit_exits) = listed(list, unit.exits) else {
                break;
            };
            let held = exits.len();
            for exit in unit_exits {
                if !exits.contains(exit) {
                    exits.push(*exit);
                }
            }
            if exits.len() > held {
                (room, stub) = (self.exits_room(Some(&exits)), self.stub_bytes(exits.len()));
            }
            replaced += unit.size;
            size += unit.size + unit.sites as usize * BYTES_PER_SITE;
            if room == 0 || (size > room && (fewest > 1 || ended)) {
                break;
            }
            let ends = taken >= fewest && cuts[unit.end] != Cut::Held;
            if ends && replaced > stub {
                longest = Some((taken, exits.len()));
            }
            ended |= ends;
        }
        let (taken, held) = longest?;
        exits.truncate(held);
        exits.sort();
        let region = self.region(node, arm, units[0].start, units[taken - 1].end, exits);
        Some((region, taken))
    }

    /// A region may start at an empty, reachable cut, but not before a block whose routing
    /// check joins its parent's.
    fn can_start(&self, node: u32, arm: u32, start: usize) -> bool {
        let data = &self.ir.nodes[node as usize].arms[arm as usize];
        if data.cuts[start] != Cut::Empty {
            return false;
        }
        !matches!(data.items[start], Item::Node(child) if self.frame.merged[child as usize])
    }

    /// The region `start..end` with its items' `exits`, sorted.
    fn region(&self, node: u32, arm: u32, start: usize, end: usize, exits: Vec<Exit>) -> Region {
        let items = &self.ir.nodes[node as usize].arms[arm as usize];
        let (mut first_site, mut sites) = (u32::MAX, 0);
        for item in start..end {
            let (first, count) = self.item_sites(node, arm, item);
            if count > 0 {
                first_site = first_site.min(first);
                sites += count;
            }
        }
        Region {
            node,
            arm,
            start: start as u32,
            end: end as u32,
            first_site: if sites == 0 { 0 } else { first_site },
            sites,
            exits,
            ends_unreachable: items.cuts[end] == Cut::Unreachable,
        }
    }

    /// The live sites inside an item, as (first ID, count).
    fn item_sites(&self, node: u32, arm: u32, item: usize) -> (u32, u32) {
        match self.ir.nodes[node as usize].arms[arm as usize].items[item] {
            Item::Site(site) => (site, 1),
            Item::Node(child) => {
                let child = &self.ir.nodes[child as usize];
                (child.first_site, child.sites)
            }
            Item::Op(_) => (u32::MAX, 0),
        }
    }

    /// Each of an arm's items' exits, or `None` when no region may hold it: a branch out of it
    /// carries operands (a construct with results, or a loop with parameters), or returning from
    /// it takes more values than a function may.
    fn arm_exits(&self, node: u32, arm: u32) -> (Vec<Exit>, Vec<Exits>) {
        // The labels in scope in the arm, outermost first: its own construct's and its
        // ancestors'. Every label an item branches to is one of them.
        let mut labels = Vec::new();
        let mut ancestor = Some(node);
        while let Some(current) = ancestor {
            labels.push(current);
            ancestor = self.ir.nodes[current as usize]
                .parent
                .map(|(parent, _)| parent);
        }
        labels.reverse();
        let items = &self.ir.nodes[node as usize].arms[arm as usize].items;
        let mut list = Vec::new();
        let mut targets = Vec::new();
        let exits = items
            .iter()
            .map(|item| {
                targets.clear();
                match *item {
                    Item::Op(op) => op_targets(self.ir, op, &labels, &mut targets),
                    Item::Site(_) => {}
                    Item::Node(child) => targets.extend_from_slice(&self.escapes[child as usize]),
                }
                self.list(&mut targets, &mut list)
            })
            .collect();
        (list, exits)
    }

    /// Adds an item's exit `targets`, sorted, to the arm's exit `list`, or gives `None` when no
    /// region may hold the item.
    fn list(&self, targets: &mut Vec<Exit>, list: &mut Vec<Exit>) -> Exits {
        let start = list.len() as u32;
        if targets.is_empty() {
            return Some((start, start));
        }
        targets.sort();
        targets.dedup();
        let carried = targets.iter().any(|exit| !self.carries_nothing(*exit));
        if carried || !self.holds_values(targets) {
            return None;
        }
        list.extend_from_slice(targets);
        Some((start, list.len() as u32))
    }

    fn carries_nothing(&self, exit: Exit) -> bool {
        let Exit::Node(node) = exit else {
            return true;
        };
        let data = &self.ir.nodes[node as usize];
        if data.kind == Kind::Loop {
            return data.params.is_empty();
        }
        data.results.is_empty()
    }
}

/// Per node: the labels outside it that the branches inside it target, as exits. One walk over
/// the function, each construct's set added to its parent's when the walk leaves it. Every label
/// a branch targets is in scope, so a set holds no more than the construct's depth.
fn escapes(ir: &FunctionIr<'_>) -> Vec<Vec<Exit>> {
    let mut escapes = vec![Vec::new(); ir.nodes.len()];
    let mut targets = Vec::new();
    // The labels in scope, outermost first, and the walk's (node, arm, next item) positions.
    let mut labels = vec![0];
    let mut walk = vec![(0u32, 0usize, 0usize)];
    while let Some(&(node, arm, item)) = walk.last() {
        let arms = &ir.nodes[node as usize].arms;
        let Some(&next) = arms[arm].items.get(item) else {
            walk.pop();
            if arm + 1 < arms.len() {
                walk.push((node, arm + 1, 0));
                continue;
            }
            labels.pop();
            leave(ir, &mut escapes, node);
            continue;
        };
        if let Some(top) = walk.last_mut() {
            top.2 += 1;
        }
        targets.clear();
        // A construct's catch labels are its own branches out.
        let at = match next {
            Item::Op(op) => {
                op_targets(ir, op, &labels, &mut targets);
                node
            }
            Item::Site(_) => node,
            Item::Node(child) => {
                catch_targets(ir, child, &labels, &mut targets);
                labels.push(child);
                walk.push((child, 0, 0));
                child
            }
        };
        add(&mut escapes[at as usize], &targets);
    }
    escapes
}

/// Drops a construct's own label from its escaping labels once the walk leaves it, and adds the
/// rest to its parent's.
fn leave(ir: &FunctionIr<'_>, escapes: &mut [Vec<Exit>], node: u32) {
    escapes[node as usize].retain(|exit| *exit != Exit::Node(node));
    let Some((parent, _)) = ir.nodes[node as usize].parent else {
        return;
    };
    let settled = core::mem::take(&mut escapes[node as usize]);
    add(&mut escapes[parent as usize], &settled);
    escapes[node as usize] = settled;
}

/// Adds `exits` to the set `escaping`.
fn add(escaping: &mut Vec<Exit>, exits: &[Exit]) {
    for exit in exits {
        if !escaping.contains(exit) {
            escaping.push(*exit);
        }
    }
}

/// The label `relative` labels out from the innermost of `labels`, as an exit.
fn label(labels: &[u32], relative: usize) -> Exit {
    let node = labels
        .len()
        .checked_sub(1 + relative)
        .map_or(0, |position| labels[position]);
    if node == 0 {
        return Exit::Root;
    }
    Exit::Node(node)
}

/// The labels an operator branches to, with `labels` in scope.
fn op_targets(ir: &FunctionIr<'_>, op: u32, labels: &[u32], exits: &mut Vec<Exit>) {
    match &ir.ops[op as usize] {
        Operator::Br { relative_depth } | Operator::BrIf { relative_depth } => {
            exits.push(label(labels, *relative_depth as usize));
        }
        Operator::BrTable { targets } => {
            let depths = targets.targets().filter_map(Result::ok);
            let depths = depths.chain([targets.default()]);
            exits.extend(depths.map(|depth| label(labels, depth as usize)));
        }
        Operator::Return => exits.push(Exit::Root),
        _ => {}
    }
}

/// A `try_table`'s catch labels, which count from the construct's enclosing label.
fn catch_targets(ir: &FunctionIr<'_>, node: u32, labels: &[u32], exits: &mut Vec<Exit>) {
    let data = &ir.nodes[node as usize];
    let Some(open) = data.open else {
        return;
    };
    let Operator::TryTable { try_table } = &ir.ops[open as usize] else {
        return;
    };
    for catch in &try_table.catches {
        let relative = crate::ir::catch_label(*catch) as usize;
        exits.push(label(labels, relative));
    }
}

#[cfg(test)]
mod tests {
    use super::{Exit, Frame, Measure, Region, select};
    use crate::ir::{Arm, Cut, FunctionIr, Item, Kind, Node};
    use alloc::vec;
    use alloc::vec::Vec;
    use wasmparser::Operator;

    /// Frame values, all `i32`, so a region function adds 256 + 10 * 3 + 10 * 2 = 306 bytes besides
    /// its items, 30 more per exit, and each stub takes 10 * 2 * 3 + 32 = 92 bytes, 96 with a
    /// return exit.
    const VALUES: usize = 10;
    const I32_ZERO_BYTES: usize = 2;
    /// The budget that leaves a region function without exits REGION_ITEMS bytes of items.
    const BUDGET: usize = 1306;
    const REGION_ITEMS: u32 = 1000;
    /// The root arm's bytes besides its items, so it has 1,106 bytes of room for them.
    const ARM_OVERHEAD: u32 = 200;
    /// `flat_arm`'s `nop`s: their 92-byte stubs and the dead `nop` are over the root arm's room
    /// together.
    const PLAIN: usize = 13;
    /// Stubs a group without exits holds: 10 * 92 = 920 bytes, and an eleventh is over
    /// REGION_ITEMS.
    const GROUPED: u32 = 10;
    /// `nested_block`'s block: its node, its bytes and those of each `nop` in it, and the bytes
    /// before its arm. With its `return` it has 1,306 - 256 - 2 * 10 * 3 - 10 * 2 = 970 bytes of
    /// room, less than its 990, though a region without exits holds REGION_ITEMS.
    const BLOCK: u32 = 1;
    const NESTED_BLOCK: u32 = 990;
    const BLOCK_NOP: u32 = 245;
    const BLOCK_HEADER: u32 = 2;
    const RETURN_BYTES: u32 = 4;
    /// Sites in each region of `sited_arm`, and the bytes of each, so five fill a region with
    /// their routing: 5 * (196 + 4) = 1,000.
    const SITES_PER_REGION: u32 = 5;
    const SITE_BYTES: u32 = 196;
    /// Regions in `sited_arm`: their 92-byte stubs are over the root arm's room.
    const SITED_REGIONS: u32 = 20;

    const FRAME: Frame<'static> = Frame {
        merged: &[false, false],
        values: VALUES,
        returns: 0,
        zeros: VALUES * I32_ZERO_BYTES,
        return_zeros: 0,
    };
    /// FRAME for a function returning an `i32`: a region that can return adds 2 * 2 more bytes
    /// for its result's zero on its end and its capture path, so it has 1,306 - 256 - 2 * 10 * 3
    /// - 10 * 2 - 2 * 2 = 966 bytes of room.
    const RETURNING: Frame<'static> = Frame {
        returns: 1,
        return_zeros: I32_ZERO_BYTES,
        ..FRAME
    };
    const RETURNING_ROOM: u32 = 966;

    /// A function whose root arm holds `items`, with the stack `cuts` between them, and the
    /// measured offsets the item `sizes` give after ARM_OVERHEAD bytes.
    fn function(
        ops: Vec<Operator<'static>>,
        items: Vec<Item>,
        cuts: Vec<Cut>,
        sizes: &[u32],
    ) -> (FunctionIr<'static>, Measure) {
        let root = Node {
            kind: Kind::Function,
            open: None,
            offset: 0,
            arms: vec![Arm { items, cuts }],
            parent: None,
            dead: false,
            has_site: false,
            params: Vec::new(),
            results: Vec::new(),
            outer: Vec::new(),
            catch_target: false,
            first_site: 0,
            sites: 0,
        };
        let ir = FunctionIr {
            ops,
            nodes: vec![root],
            sites: Vec::new(),
            locals: Vec::new(),
            declared: Vec::new(),
            results: Vec::new(),
            site_live: Vec::new(),
            all_live: false,
        };
        let mut measure = Measure::new(&ir);
        let mut at = ARM_OVERHEAD;
        for (start, size) in measure.items[0][0].iter_mut().zip(sizes) {
            *start = at;
            at += size;
        }
        measure.arms[0][0] = (0, at);
        (ir, measure)
    }

    /// A function whose root arm is PLAIN `nop`s of REGION_ITEMS bytes each, a `return`, and a dead
    /// `nop` of REGION_ITEMS bytes.
    fn flat_arm() -> (FunctionIr<'static>, Measure) {
        let ops: Vec<Operator<'static>> = (0..PLAIN)
            .map(|_| Operator::Nop)
            .chain([Operator::Return, Operator::Nop])
            .collect();
        let items = (0..ops.len() as u32).map(Item::Op).collect();
        let mut cuts = vec![Cut::Empty; PLAIN + 1];
        cuts.extend([Cut::Unreachable, Cut::Unreachable]);
        let mut sizes = vec![REGION_ITEMS; PLAIN];
        sizes.extend([RETURN_BYTES, REGION_ITEMS]);
        function(ops, items, cuts, &sizes)
    }

    /// A function whose root arm is SITED_REGIONS * SITES_PER_REGION sites of SITE_BYTES each.
    fn sited_arm() -> (FunctionIr<'static>, Measure) {
        let sites = SITED_REGIONS * SITES_PER_REGION;
        let items = (0..sites).map(Item::Site).collect();
        let cuts = vec![Cut::Empty; sites as usize + 1];
        function(Vec::new(), items, cuts, &vec![SITE_BYTES; sites as usize])
    }

    /// A function whose root arm holds a block of `bytes` bytes whose arm is `block` with `sizes`,
    /// then a `nop` of REGION_ITEMS bytes. The input is unreachable after the block's last item.
    fn block_in_root(
        block: Vec<Operator<'static>>,
        sizes: &[u32],
        bytes: u32,
    ) -> (FunctionIr<'static>, Measure) {
        let count = block.len() as u32;
        let mut ops = block;
        ops.push(Operator::Nop);
        let (mut ir, mut measure) = function(
            ops,
            vec![Item::Node(BLOCK), Item::Op(count)],
            vec![Cut::Empty; 3],
            &[bytes, REGION_ITEMS],
        );
        let block_items = (0..count).map(Item::Op).collect();
        let mut block_cuts = vec![Cut::Empty; count as usize];
        block_cuts.push(Cut::Unreachable);
        ir.nodes.push(Node {
            kind: Kind::Block,
            open: None,
            offset: 0,
            arms: vec![Arm {
                items: block_items,
                cuts: block_cuts,
            }],
            parent: Some((0, 0)),
            dead: false,
            has_site: false,
            params: Vec::new(),
            results: Vec::new(),
            outer: Vec::new(),
            catch_target: false,
            first_site: 0,
            sites: 0,
        });
        measure.items.push(vec![vec![0; count as usize]]);
        measure.arms.push(vec![(0, 0)]);
        let mut at = ARM_OVERHEAD + BLOCK_HEADER;
        for (start, size) in measure.items[1][0].iter_mut().zip(sizes) {
            *start = at;
            at += size;
        }
        measure.arms[1][0] = (ARM_OVERHEAD + BLOCK_HEADER, at);
        (ir, measure)
    }

    /// A block of NESTED_BLOCK bytes whose arm is four `nop`s and a `return`.
    fn nested_block() -> (FunctionIr<'static>, Measure) {
        let mut ops = vec![Operator::Nop; 4];
        ops.push(Operator::Return);
        let mut sizes = vec![BLOCK_NOP; 4];
        sizes.push(RETURN_BYTES);
        block_in_root(ops, &sizes, NESTED_BLOCK)
    }

    /// A function whose root arm is `count` `nop`s of `size` bytes each.
    fn nops(count: usize, size: u32) -> (FunctionIr<'static>, Measure) {
        let ops = vec![Operator::Nop; count];
        let items = (0..count as u32).map(Item::Op).collect();
        function(ops, items, vec![Cut::Empty; count + 1], &vec![size; count])
    }

    fn regions_in(outline: &super::Outline, node: u32) -> Vec<(u32, u32)> {
        let inside = outline.regions.iter().filter(|region| region.node == node);
        inside.map(span).collect()
    }

    fn span(region: &Region) -> (u32, u32) {
        (region.start, region.end)
    }

    /// Packing cuts each `nop` into a region. The `return` alone is smaller than its stub, and
    /// with the dead `nop` after it over a region's room, so it stays in the arm. The stubs keep
    /// the arm over its room, so the next pass groups as many as a region holds, then the other
    /// three with the `return`, and a third pass groups both groups. The dead `nop` stays.
    #[test]
    fn a_group_stays_within_the_region_budget() {
        let (ir, measure) = flat_arm();
        let outline = select(&ir, &FRAME, &measure, BUDGET);
        let spans: Vec<(u32, u32)> = outline.regions.iter().map(span).collect();
        let plain = PLAIN as u32;
        let mut expected: Vec<(u32, u32)> = (0..plain).map(|item| (item, item + 1)).collect();
        expected.extend([(0, GROUPED), (GROUPED, plain + 1), (0, plain + 1)]);
        assert_eq!(spans, expected);
        let (outer, first) = (Some(plain + 2), Some(plain));
        assert_eq!(
            outline.at(0, 0, 0, None),
            outer,
            "the body calls the outer group"
        );
        assert_eq!(outline.at(0, 0, 0, outer), first);
        assert_eq!(outline.at(0, 0, 0, first), Some(0));
        assert_eq!(outline.at(0, 0, 0, Some(0)), None);
    }

    /// A region of `nop`s within the room a smaller budget leaves, 80 bytes, is smaller than its
    /// 92-byte stub, so cutting it would grow the arm: none is cut.
    #[test]
    fn no_region_is_cut_where_its_stub_is_no_smaller_than_its_items() {
        const ROOM: usize = 80;
        const NOP: u32 = 40;
        let (ir, measure) = nops(50, NOP);
        let outline = select(&ir, &FRAME, &measure, BUDGET - REGION_ITEMS as usize + ROOM);
        let spans: Vec<(u32, u32)> = outline.regions.iter().map(span).collect();
        assert_eq!(spans, []);
    }

    /// Below 306 bytes a region function's return paths alone are over the budget, so no region
    /// is cut, however large its items.
    #[test]
    fn no_region_is_cut_where_its_return_paths_leave_no_room() {
        const OVERHEAD: usize = 306;
        let (ir, measure) = nops(2, 5 * REGION_ITEMS);
        let outline = select(&ir, &FRAME, &measure, OVERHEAD - 1);
        assert!(outline.regions.is_empty());
        let outline = select(&ir, &FRAME, &measure, OVERHEAD + 1);
        assert_eq!(outline.regions.len(), 2);
    }

    /// A region that can return charges its result's zero on its end and on its capture path:
    /// a `nop` and the `return` after it come to one byte more than its room, so the `nop` is cut
    /// alone.
    #[test]
    fn a_returning_region_charges_its_results_on_every_path_but_the_return() {
        let ops = vec![Operator::Nop, Operator::Return, Operator::Nop];
        let items = (0..3).map(Item::Op).collect();
        let cuts = vec![Cut::Empty, Cut::Empty, Cut::Unreachable, Cut::Unreachable];
        let nop = RETURNING_ROOM + 1 - RETURN_BYTES;
        let sizes = [nop, RETURN_BYTES, REGION_ITEMS];
        let (ir, measure) = function(ops, items, cuts, &sizes);
        let outline = select(&ir, &RETURNING, &measure, BUDGET);
        assert_eq!(span(&outline.regions[0]), (0, 1));
    }

    /// A region's exits are sorted, whatever order its items branch in: the block's `br_if` to
    /// its own label comes before its `return`.
    #[test]
    fn a_region_lists_its_exits_in_order() {
        const BRANCHING_BLOCK: u32 = 1010;
        let ops = vec![
            Operator::BrIf { relative_depth: 0 },
            Operator::Nop,
            Operator::Nop,
            Operator::Return,
        ];
        let sizes = [RETURN_BYTES, 400, 400, RETURN_BYTES];
        let (ir, measure) = block_in_root(ops, &sizes, BRANCHING_BLOCK);
        let outline = select(&ir, &FRAME, &measure, BUDGET);
        let inside: Vec<&Region> = outline
            .regions
            .iter()
            .filter(|region| region.node == BLOCK)
            .collect();
        assert_eq!(inside.len(), 1);
        assert_eq!(inside[0].exits, [Exit::Root, Exit::Node(BLOCK)]);
    }

    /// A group routes each site it holds, so its stubs count their sites' routing bytes: eight
    /// stubs of five-site regions take 8 * (92 + 5 * 4) = 896 bytes and a ninth would be over the
    /// budget, though nine stubs alone take 828. Two groups of eight leave the arm in its room.
    #[test]
    fn a_group_counts_the_routing_of_the_sites_it_holds() {
        let (ir, measure) = sited_arm();
        let outline = select(&ir, &FRAME, &measure, BUDGET);
        let regions = SITED_REGIONS as usize;
        assert!(
            outline.regions[..regions]
                .iter()
                .all(|region| region.sites == SITES_PER_REGION)
        );
        let groups: Vec<(u32, u32)> = outline.regions[regions..].iter().map(span).collect();
        let per_group = 8 * SITES_PER_REGION;
        assert_eq!(groups, [(0, per_group), (per_group, 2 * per_group)]);
    }

    /// A construct is shrunk to the room a region holding it would have with its exits. The
    /// block's `return` leaves 970 bytes of room, so its 990 bytes are cut inside it, though a
    /// region without exits would hold them.
    #[test]
    fn a_construct_is_shrunk_to_the_room_its_own_exits_leave() {
        let (ir, measure) = nested_block();
        let outline = select(&ir, &FRAME, &measure, BUDGET);
        assert_eq!(regions_in(&outline, BLOCK), [(0, 4)]);
    }
}
