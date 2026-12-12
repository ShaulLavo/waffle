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
//! shrinks each construct too large for any region until it fits one, then packs its items
//! greedily into regions. A shrunk construct may itself sit in a region, so regions nest, and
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

mod budget;
pub use budget::Frame;

/// The most parameters or results an engine accepts on a function type (the JS API's limit).
pub const MAX_FUNCTION_VALUES: usize = 1000;
/// How many nested constructs selection shrinks through before it packs the arm it is in, so
/// deeply nested input can't exhaust the native stack.
const MAX_FIT_DEPTH: u32 = 64;
/// Encoded bytes a region function adds per site inside it, routing into it again.
const BYTES_PER_SITE: usize = 4;

/// One bit per enclosing label, numbered by depth from the function. Only arms through
/// MAX_FIT_DEPTH can be packed. A deeper label is internal to every candidate around it.
type Exits = u128;
const ROOT: Exits = 1;
const _: () = assert!(MAX_FIT_DEPTH < Exits::BITS);

fn label(depth: usize) -> Exits {
    ROOT.checked_shl(depth as u32).unwrap_or_default()
}

fn branches(operator: &Operator<'_>, depth: usize) -> Exits {
    let target = |relative: u32| label(depth.saturating_sub(relative as usize));
    match operator {
        Operator::Br { relative_depth } | Operator::BrIf { relative_depth } => {
            target(*relative_depth)
        }
        Operator::BrTable { targets } => targets
            .targets()
            .filter_map(Result::ok)
            .fold(target(targets.default()), |set, relative| {
                set | target(relative)
            }),
        Operator::Return => ROOT,
        // Catch labels count from the enclosing construct, before the try_table opens.
        Operator::TryTable { try_table } => try_table
            .catches
            .iter()
            .fold(0, |set, catch| set | target(crate::ir::catch_label(*catch))),
        _ => 0,
    }
}

/// A label outside a region that a branch inside it targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Exit {
    /// The function's own label: a return.
    Root,
    /// A construct's label.
    Node(u32),
}

/// Depth order is the original exit-code order, from the function down through the
/// ancestors. Only a chosen region needs the actual list.
fn destinations(labels: &[Exit], mut bits: Exits) -> Vec<Exit> {
    let mut targets = Vec::with_capacity(bits.count_ones() as usize);
    while bits != 0 {
        targets.push(labels[bits.trailing_zeros() as usize]);
        bits &= bits - 1;
    }
    targets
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
    /// Outward destinations of each nested item, collected in the same walk as its offsets.
    exits: Vec<Exits>,
    pub items: Vec<Vec<Vec<u32>>>,
    pub arms: Vec<Vec<(u32, u32)>>,
}

impl Measure {
    pub fn new(ir: &FunctionIr<'_>) -> Measure {
        Measure {
            exits: vec![0; ir.nodes.len()],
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

    pub fn note_exits(&mut self, ir: &FunctionIr<'_>, node: u32, item: Item, depth: usize) {
        let (owner, op) = match item {
            Item::Op(op) => (node, Some(op)),
            Item::Node(child) => (child, ir.nodes[child as usize].open),
            Item::Site(_) => return,
        };
        if let Some(op) = op {
            self.exits[owner as usize] |= branches(&ir.ops[op as usize], depth);
        }
    }

    /// A branch to the construct's own label stays inside it. Its other destinations
    /// are also destinations of its parent, including exits from either arm of an if.
    pub fn close_node(&mut self, ir: &FunctionIr<'_>, node: u32, depth: usize) {
        let Some((parent, _)) = ir.nodes[node as usize].parent else {
            return;
        };
        self.exits[node as usize] &= !label(depth);
        self.exits[parent as usize] |= self.exits[node as usize];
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
pub fn select(
    ir: &FunctionIr<'_>,
    frame: &Frame<'_>,
    measure: &Measure,
    budget: usize,
    force: bool,
) -> Outline {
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
        budget,
        force,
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
    /// Each region gets this many bytes, including its own exits.
    budget: usize,
    /// An explicit zero asks for every legal cut, even if the stub grows the caller.
    force: bool,
    outline: Outline,
}

impl Selector<'_, '_> {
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

    /// Shrinks an arm to about `budget` bytes: first each construct too large for a region
    /// (`depth` constructs deep at most), then by packing its items into regions.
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
        for (item, size) in sizes.iter_mut().enumerate() {
            let Item::Node(child) = items[item] else {
                continue;
            };
            let room = self
                .frame
                .room(self.budget, self.measure.exits[child as usize]);
            if depth < MAX_FIT_DEPTH && *size > room {
                *size = self.fit_node(child, room, depth + 1);
            }
        }
        let shrunk = overhead + sizes.iter().sum::<usize>();
        if shrunk <= budget {
            return shrunk;
        }
        let room = budget.saturating_sub(overhead);
        overhead + self.pack(node, arm, &sizes, room, depth)
    }

    /// Packs an arm's items into regions until they come to at most `room` bytes, then, while
    /// the regions' stubs keep it over, groups at least two stubs and items at a time into a
    /// region that holds them. Returns the items' size afterwards.
    fn pack(&mut self, node: u32, arm: u32, sizes: &[usize], room: usize, depth: u32) -> usize {
        let items = &self.ir.nodes[node as usize].arms[arm as usize].items;
        let mut units: Vec<Unit> = (0..sizes.len())
            .map(|item| Unit {
                start: item,
                end: item + 1,
                size: sizes[item],
                sites: self.item_sites(node, arm, item).1,
                exits: match items[item] {
                    Item::Node(child) => self.measure.exits[child as usize],
                    Item::Op(op) => branches(&self.ir.ops[op as usize], depth as usize),
                    Item::Site(_) => 0,
                },
            })
            .collect();
        let mut labels = Vec::new();
        let mut ancestor = Some(node);
        while let Some(current) = ancestor {
            labels.push(if current == 0 {
                Exit::Root
            } else {
                Exit::Node(current)
            });
            ancestor = self.ir.nodes[current as usize]
                .parent
                .map(|(parent, _)| parent);
        }
        labels.reverse();
        let mut fewest = 1;
        loop {
            let (packed, formed) = self.pack_units(node, arm, &units, room, fewest, &labels);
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
        room: usize,
        fewest: usize,
        labels: &[Exit],
    ) -> (Vec<Unit>, usize) {
        let mut blocked = 0;
        for (depth, &exit) in labels.iter().enumerate() {
            if !self.carries_nothing(exit) {
                blocked |= label(depth);
            }
        }
        let cuts = &self.ir.nodes[node as usize].arms[arm as usize].cuts;
        let mut rest: usize = units.iter().map(|unit| unit.size).sum();
        let mut total = 0;
        let mut packed = Vec::new();
        let mut formed = 0;
        let mut index = 0;
        while index < units.len() && total + rest > room {
            let region = self
                .can_start(node, arm, units[index].start)
                .then(|| self.longest(&units[index..], fewest, cuts, blocked))
                .flatten();
            let Some((taken, exits)) = region else {
                total += units[index].size;
                rest -= units[index].size;
                packed.push(units[index]);
                index += 1;
                continue;
            };
            let start = units[index].start;
            let end = units[index + taken - 1].end;
            let region = self.region(node, arm, start, end, destinations(labels, exits));
            let stub = Unit {
                start: region.start as usize,
                end: region.end as usize,
                size: self.frame.stub_bytes(exits, region.sites),
                exits,
                sites: region.sites,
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

    /// Keep the longest fitting cut that makes the caller smaller. When the first
    /// indivisible run alone is too large, let the chooser judge it by its emitted size,
    /// provided its returns leave room for items. A group must always fit.
    fn longest(
        &self,
        units: &[Unit],
        fewest: usize,
        cuts: &[Cut],
        blocked: Exits,
    ) -> Option<(usize, Exits)> {
        let mut best = None;
        let mut indivisible = fewest == 1;
        let (mut size, mut sites, mut exits) = (0, 0, 0);
        let mut room = self.frame.room(self.budget, exits);
        let mut stub = self.frame.stub_bytes(exits, sites);
        for (taken, unit) in (1..).zip(units) {
            let added = unit.exits & !exits;
            exits |= added;
            if added != 0 && (added & blocked != 0 || !self.frame.fits_results(exits)) {
                break;
            }
            if added != 0 || (sites == 0 && unit.sites != 0) {
                room = self.frame.room(self.budget, exits);
                stub = self.frame.stub_bytes(exits, sites + unit.sites);
            }
            size += unit.size;
            sites += unit.sites;
            let over = size + sites as usize * BYTES_PER_SITE > room;
            if (!self.force && room == 0) || (!indivisible && (over || room <= stub)) {
                break;
            }
            if taken < fewest || cuts[unit.end] == Cut::Held {
                continue;
            }
            indivisible = false;
            if self.force || size > stub {
                best = Some((taken, exits));
            }
        }
        best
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

#[cfg(test)]
mod tests {
    use super::{Frame, Measure, Region, select};
    use crate::ir::{Arm, Cut, FunctionIr, Item, Kind, Node};
    use alloc::vec;
    use alloc::vec::Vec;
    use wasmparser::{Operator, ValType};

    /// Fifteen i32 values cost 30 bytes per load or zero set. The stub is 92 bytes.
    const VALUES: usize = 15;
    /// A plain region has 1,000 bytes for items after its declarations, control flow and returns.
    const BUDGET: usize = 1_319;
    const REGION_ITEMS: u32 = 1_000;
    /// Leave 1,106 bytes of room for items in the root arm.
    const ARM_OVERHEAD: u32 = 213;
    const PLAIN: usize = 10;
    /// More than the returning stub, so this synthetic item can shrink.
    const RETURN_BYTES: u32 = 110;
    /// Sites in each region of `sited_arm`, and the bytes of each, so five fill a region with
    /// their routing: 5 * (196 + 4) = 1,000.
    const SITES_PER_REGION: u32 = 5;
    const SITE_BYTES: u32 = 196;
    /// Regions in `sited_arm`: their 92-byte stubs are over the root arm's room.
    const SITED_REGIONS: u32 = 20;

    fn frame() -> Frame<'static> {
        Frame::new(
            &[false],
            &[ValType::I32; VALUES],
            &[],
            &[wasm_encoder::ValType::I32],
        )
        .unwrap()
    }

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

    fn span(region: &Region) -> (u32, u32) {
        (region.start, region.end)
    }

    /// Packing cuts each `nop` and the `return` into a region, then groups their stubs. The
    /// `return` region's stub and the dead `nop` after it are over the region budget together, so
    /// no group starts there; the next pass groups it with the first group's stub instead, and
    /// the arm fits with the dead `nop` left in it.
    #[test]
    fn a_group_stays_within_the_region_budget() {
        let (ir, measure) = flat_arm();
        let outline = select(&ir, &frame(), &measure, BUDGET, false);
        let spans: Vec<(u32, u32)> = outline.regions.iter().map(span).collect();
        let plain = PLAIN as u32;
        let mut expected: Vec<(u32, u32)> = (0..plain).map(|item| (item, item + 1)).collect();
        expected.extend([(plain, plain + 1), (0, plain), (0, plain + 1)]);
        assert_eq!(spans, expected);
        let outer = outline.at(0, 0, 0, None);
        let first = (outline.regions.len() - 2) as u32;
        assert_eq!(outer, Some(first + 1), "the body calls the outer group");
        assert_eq!(outline.at(0, 0, 0, outer), Some(first));
        assert_eq!(outline.at(0, 0, 0, Some(first)), Some(0));
        assert_eq!(outline.at(0, 0, 0, Some(0)), None);
    }

    #[test]
    fn a_cut_must_save_space_and_have_room_for_its_returns() {
        let frame = frame();
        let stub = frame.stub_bytes(0, 0);
        let fixed = BUDGET - frame.room(BUDGET, 0);
        for room in [0, stub - 1, stub, stub + 1] {
            let sizes = vec![room.max(1) as u32; 50];
            let ops = vec![Operator::Nop; sizes.len()];
            let items = (0..sizes.len() as u32).map(Item::Op).collect();
            let cuts = vec![Cut::Empty; sizes.len() + 1];
            let (ir, measure) = function(ops, items, cuts, &sizes);
            let outline = select(&ir, &frame, &measure, fixed + room, false);
            assert_eq!(outline.regions.is_empty(), room <= stub, "room {room}");
        }
    }

    #[test]
    fn only_explicit_zero_forces_cuts_even_when_the_stub_grows() {
        let ops = vec![Operator::Nop; 3];
        let items = (0..3).map(Item::Op).collect();
        let (ir, measure) = function(ops, items, vec![Cut::Empty; 4], &[1, 1, 1]);
        assert!(select(&ir, &frame(), &measure, 0, false).regions.is_empty());
        let forced = select(&ir, &frame(), &measure, 0, true);
        let spans: Vec<_> = forced.regions.iter().map(span).collect();
        assert_eq!(spans, [(0, 1), (1, 2), (2, 3)]);
    }

    #[test]
    fn the_first_indivisible_run_still_needs_room_after_its_returns() {
        let frame = frame();
        let fixed = BUDGET - frame.room(BUDGET, 0);
        let ops = vec![Operator::Nop; 2];
        let items = vec![Item::Op(0), Item::Op(1)];
        let (ir, measure) = function(ops, items, vec![Cut::Empty; 3], &[REGION_ITEMS; 2]);
        assert!(
            select(&ir, &frame, &measure, fixed, false)
                .regions
                .is_empty()
        );
        let outline = select(&ir, &frame, &measure, fixed + 1, false);
        let spans: Vec<_> = outline.regions.iter().map(span).collect();
        assert_eq!(spans, [(0, 1), (1, 2)]);
    }

    #[test]
    fn a_returning_region_pads_both_fallthrough_and_capture() {
        let frame = Frame::new(
            &[false],
            &[ValType::I32; VALUES],
            &[ValType::V128],
            &[wasm_encoder::ValType::I32, wasm_encoder::ValType::V128],
        )
        .unwrap();
        // Control flow, scratch, capture, two sets of local.get, exit, two v128.const zeros.
        let room = BUDGET as u32 - (256 + 5 + 30 + 60 + 7 + 2 * 18);
        for extra in [0, 1] {
            let ops = vec![Operator::Nop, Operator::Return, Operator::Nop];
            let items = (0..3).map(Item::Op).collect();
            let cuts = vec![Cut::Empty, Cut::Empty, Cut::Unreachable, Cut::Unreachable];
            let sizes = [room + extra - 1, 1, REGION_ITEMS];
            let (ir, measure) = function(ops, items, cuts, &sizes);
            let outline = select(&ir, &frame, &measure, BUDGET, false);
            assert_eq!(span(&outline.regions[0]), (0, 2 - extra));
        }
    }

    /// A group routes each site it holds, so its stubs count their sites' routing bytes: eight
    /// stubs of five-site regions take 8 * (92 + 5 * 4) = 896 bytes and a ninth would be over the
    /// budget, though nine stubs alone take 828. Two groups of eight leave the arm in its room.
    #[test]
    fn a_group_counts_the_routing_of_the_sites_it_holds() {
        let (ir, measure) = sited_arm();
        let outline = select(&ir, &frame(), &measure, BUDGET, false);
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
}
