//! The route shape of a closure function (S4 §4.4 steps 1, 2 and 7), projected without
//! transforming anything.
//!
//! The walk records a tree of constructs. Each construct has arms (a body, or an `if`'s two
//! arms), and each arm lists its items in order: sites and nested constructs. From the tree:
//!
//! - **Targets.** An arm's route targets are its sites and the nested constructs that contain a
//!   site. Each site gets two route blocks (`$after_k`, `$rw_k`) at the arm's start. A nested
//!   target gets one (`$rw`), except a routed `if`, whose trampoline blocks (a join block and one
//!   per routed arm) open at the arm's start instead and are its route targets.
//! - **Merged checks.** Arms that start at one program point share one routing check. A `block`
//!   or `try_table` that is the first instruction of its parent arm starts at the parent arm's
//!   point, so its body joins the parent's group and needs no route block of its own. A `loop`
//!   body and each `if` arm start a new point.
//! - **Nesting depth after the pass.** Code in an arm before item `i` sits inside the route blocks
//!   of every target after `i`. The function body sits inside three wrapper blocks (`$trap` for
//!   the routing default, `$capture`, `$body`).
//! - **`br_table` entries.** A check's `br_table` is indexed by site ID over the contiguous range
//!   of sites under its group, so it has one entry per site: a site's own `$rw`, or the route
//!   block of the nested target that holds it. Each entry is a depth relative to the check.
//!
//! The walk never recurses, so deeply nested input can't exhaust the stack.

use alloc::vec;
use alloc::vec::Vec;
use wasmparser::ValType;

/// Wrapper blocks around every closure function's body: `$trap`, `$capture`, `$body`.
pub const WRAPPER_BLOCKS: u32 = 3;
/// `br $capture` from code at absolute depth `d` uses relative depth `d - CAPTURE_LABEL`.
pub const CAPTURE_LABEL: u32 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Function,
    Block,
    Loop,
    If,
    TryTable,
}

/// A count of values per type class, for spill locals, which the pass coalesces by type.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Values(pub [u32; Values::CLASSES]);

impl Values {
    const CLASSES: usize = 6;
    /// The class types, in the order the pass declares their spill locals. References share one
    /// class; they are never live across a site, so they never enter a record.
    pub const TYPES: [ValType; Values::CLASSES] = [
        ValType::I32,
        ValType::I64,
        ValType::F32,
        ValType::F64,
        ValType::V128,
        ValType::FUNCREF,
    ];

    fn class(ty: ValType) -> usize {
        match ty {
            ValType::I32 => 0,
            ValType::I64 => 1,
            ValType::F32 => 2,
            ValType::F64 => 3,
            ValType::V128 => 4,
            ValType::Ref(_) => 5,
        }
    }

    pub fn of(types: impl IntoIterator<Item = ValType>) -> Values {
        let mut values = Values::default();
        for ty in types {
            values.0[Values::class(ty)] += 1;
        }
        values
    }

    pub fn len(&self) -> u32 {
        self.0.iter().sum()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn plus(self, other: Values) -> Values {
        Values(core::array::from_fn(|class| self.0[class] + other.0[class]))
    }

    pub fn max(self, other: Values) -> Values {
        Values(core::array::from_fn(|class| {
            self.0[class].max(other.0[class])
        }))
    }

    /// Each class with its count.
    pub fn counts(&self) -> impl Iterator<Item = (ValType, u32)> + '_ {
        Values::TYPES.iter().copied().zip(self.0.iter().copied())
    }
}

pub struct Site {
    /// Values beneath the arguments in the current frame (§4.4 step 1, first case).
    pub beneath: Values,
    /// The call's results. With values beneath, they are spilled after the call so the values
    /// beneath can be reloaded under them.
    pub results: Values,
}

pub enum Item {
    Site(Site),
    Node(u32),
}

#[derive(Default)]
pub struct Arm {
    pub items: Vec<Item>,
    /// Instructions in this arm before its first item.
    pub leading: u32,
}

pub struct Node {
    pub kind: Kind,
    pub arms: Vec<Arm>,
    /// Parent node, arm and item position.
    pub parent: Option<(u32, u32, u32)>,
    /// Construct parameters (§4.4 step 1, third case).
    pub params: Values,
    /// Values pushed outside the construct and still on the stack when it is entered.
    pub outer: Values,
    pub has_site: bool,
    pub offset: u64,
    /// Catch clauses with a payload: target node and payload values.
    pub payload_catches: Vec<(u32, Values)>,
}

pub struct ShapeBuilder {
    pub nodes: Vec<Node>,
    frames: Vec<u32>,
}

impl Default for ShapeBuilder {
    fn default() -> Self {
        ShapeBuilder {
            nodes: vec![Node {
                kind: Kind::Function,
                arms: vec![Arm::default()],
                parent: None,
                params: Values::default(),
                outer: Values::default(),
                has_site: false,
                offset: 0,
                payload_catches: Vec::new(),
            }],
            frames: vec![0],
        }
    }
}

impl ShapeBuilder {
    fn current(&mut self) -> Option<&mut Arm> {
        let node = *self.frames.last()?;
        self.nodes[node as usize].arms.last_mut()
    }

    /// An instruction that is not an item, `else` or `end`.
    pub fn instruction(&mut self) {
        if let Some(arm) = self.current()
            && arm.items.is_empty()
        {
            arm.leading += 1;
        }
    }

    pub fn site(&mut self, site: Site) {
        if let Some(arm) = self.current() {
            arm.items.push(Item::Site(site));
        }
    }

    /// The node a branch or catch label names, counted from the innermost open construct.
    pub fn label(&self, depth: u32) -> Option<u32> {
        let index = self.frames.len().checked_sub(1 + depth as usize)?;
        Some(self.frames[index])
    }

    pub fn open(&mut self, kind: Kind, params: Values, outer: Values, offset: u64) -> u32 {
        let id = self.nodes.len() as u32;
        let parent = self.frames.last().map(|&node| {
            let arms = &self.nodes[node as usize].arms;
            let arm = arms.len() as u32 - 1;
            let position = arms.last().map_or(0, |arm| arm.items.len() as u32);
            (node, arm, position)
        });
        if let Some(arm) = self.current() {
            arm.items.push(Item::Node(id));
        }
        self.nodes.push(Node {
            kind,
            arms: vec![Arm::default()],
            parent,
            params,
            outer,
            has_site: false,
            offset,
            payload_catches: Vec::new(),
        });
        self.frames.push(id);
        id
    }

    pub fn else_(&mut self) {
        if let Some(&node) = self.frames.last() {
            self.nodes[node as usize].arms.push(Arm::default());
        }
    }

    /// Closes the innermost construct and returns it.
    pub fn close(&mut self) -> Option<u32> {
        let node = self.frames.pop()?;
        let has_site = self.nodes[node as usize]
            .arms
            .iter()
            .flat_map(|arm| &arm.items)
            .any(|item| match item {
                Item::Site(_) => true,
                Item::Node(child) => self.nodes[*child as usize].has_site,
            });
        self.nodes[node as usize].has_site = has_site;
        Some(node)
    }

    pub fn payload_catch(&mut self, try_table: u32, target: u32, values: Values) {
        self.nodes[try_table as usize]
            .payload_catches
            .push((target, values));
    }

    pub fn finish(self) -> Shape {
        Shape::new(self.nodes)
    }
}

/// Normalization cases of §4.4 step 1, counted on route paths only.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Normalization {
    pub beneath_sites: u32,
    pub beneath_values: u32,
    pub outer_constructs: u32,
    pub outer_values: u32,
    pub param_constructs: u32,
    pub param_values: u32,
    /// Catch landings with a payload whose handler code holds a site.
    pub payload_landings: u32,
    pub payload_values: u32,
    /// Sites with values beneath that return results, and those results.
    pub result_sites: u32,
    pub result_values: u32,
    pub routed_ifs: u32,
}

impl core::ops::AddAssign for Normalization {
    fn add_assign(&mut self, other: Normalization) {
        self.beneath_sites += other.beneath_sites;
        self.beneath_values += other.beneath_values;
        self.outer_constructs += other.outer_constructs;
        self.outer_values += other.outer_values;
        self.param_constructs += other.param_constructs;
        self.param_values += other.param_values;
        self.payload_landings += other.payload_landings;
        self.payload_values += other.payload_values;
        self.result_sites += other.result_sites;
        self.result_values += other.result_values;
        self.routed_ifs += other.routed_ifs;
    }
}

/// One merged routing check.
pub struct Check {
    /// The `br_table` entries, one per site in the check's range, as relative depths.
    pub entries: Vec<u32>,
    /// The default entry's relative depth: the `$trap` wrapper.
    pub default: u32,
}

/// Spill locals the pass adds to one function, coalesced by type.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Spills {
    /// Per type: the most spilled values live across one site. These locals are in U(F).
    pub live: Values,
    /// Per type: the most spilled values live at any one point, the locals declared.
    pub declared: Values,
}

pub struct Shape {
    pub nodes: Vec<Node>,
    /// Per node: whether its body joins its parent arm's check group.
    merged: Vec<bool>,
    /// Per node and arm: its check group.
    groups: Vec<Vec<u32>>,
    /// Per node and arm: route targets.
    targets: Vec<Vec<u32>>,
    /// Per node: absolute depth of its body after the pass.
    depth_after: Vec<u32>,
    /// Per node: absolute depth of its body before the pass.
    depth_before: Vec<u32>,
    /// Per node and arm: absolute depth of code at the arm's start, after the pass.
    arm_base: Vec<Vec<u32>>,
    /// Per node and arm: route blocks opened at the arm's start.
    arm_blocks: Vec<Vec<u32>>,
    /// Per node, arm and item: route blocks of the items after it, which enclose it.
    enclosing: Vec<Vec<Vec<u32>>>,
    /// Per group: whether any of its arms has a route target.
    group_checks: Vec<bool>,
    group_count: u32,
    /// Per node: sites anywhere under it.
    sites_under: Vec<u32>,
}

impl Shape {
    fn new(nodes: Vec<Node>) -> Shape {
        let mut shape = Shape {
            merged: vec![false; nodes.len()],
            groups: nodes.iter().map(|node| vec![0; node.arms.len()]).collect(),
            targets: nodes.iter().map(|node| vec![0; node.arms.len()]).collect(),
            depth_after: vec![0; nodes.len()],
            depth_before: vec![0; nodes.len()],
            arm_base: nodes.iter().map(|node| vec![0; node.arms.len()]).collect(),
            arm_blocks: nodes.iter().map(|node| vec![0; node.arms.len()]).collect(),
            enclosing: Vec::new(),
            group_checks: Vec::new(),
            sites_under: Vec::new(),
            nodes,
            group_count: 0,
        };
        shape.sites_under = shape.count_sites_under();
        shape.assign_groups();
        shape.count_targets();
        shape.assign_depths();
        shape
    }

    fn is_merged_child(&self, node: u32) -> bool {
        let data = &self.nodes[node as usize];
        let Some((parent, arm, position)) = data.parent else {
            return false;
        };
        let leading = self.nodes[parent as usize].arms[arm as usize].leading;
        matches!(data.kind, Kind::Block | Kind::TryTable) && position == 0 && leading == 0
    }

    /// Parents precede children in node order, so one forward pass sees every parent first.
    fn assign_groups(&mut self) {
        for node in 0..self.nodes.len() {
            self.merged[node] = self.is_merged_child(node as u32);
            if self.merged[node] {
                let (parent, arm, _) = self.nodes[node].parent.unwrap_or_default();
                self.groups[node][0] = self.groups[parent as usize][arm as usize];
                continue;
            }
            for arm in 0..self.nodes[node].arms.len() {
                self.groups[node][arm] = self.group_count;
                self.group_count += 1;
            }
        }
    }

    /// Route blocks an item opens at its arm's start: a site's `$after` and `$rw`, a nested
    /// target's `$rw`, or a routed `if`'s trampoline blocks.
    fn item_blocks(&self, item: &Item) -> u32 {
        match item {
            Item::Site(_) => 2,
            Item::Node(_) if !self.is_target(item) => 0,
            Item::Node(child) => self.trampoline_blocks(*child).max(1),
        }
    }

    fn is_target(&self, item: &Item) -> bool {
        match item {
            Item::Site(_) => true,
            Item::Node(child) => {
                self.nodes[*child as usize].has_site && !self.merged[*child as usize]
            }
        }
    }

    fn count_targets(&mut self) {
        self.group_checks = vec![false; self.group_count as usize];
        let mut enclosing = Vec::with_capacity(self.nodes.len());
        for node in 0..self.nodes.len() {
            let mut node_enclosing = Vec::with_capacity(self.nodes[node].arms.len());
            for arm in 0..self.nodes[node].arms.len() {
                let items = &self.nodes[node].arms[arm].items;
                let targets = items.iter().filter(|item| self.is_target(item)).count() as u32;
                let mut after = vec![0u32; items.len()];
                let mut total = 0;
                for (position, item) in items.iter().enumerate().rev() {
                    after[position] = total;
                    total += self.item_blocks(item);
                }
                self.targets[node][arm] = targets;
                self.arm_blocks[node][arm] = total;
                self.group_checks[self.groups[node][arm] as usize] |= targets > 0;
                node_enclosing.push(after);
            }
            enclosing.push(node_enclosing);
        }
        self.enclosing = enclosing;
    }

    /// Route blocks of the items after `position` in an arm: the blocks enclosing that item.
    fn enclosing_blocks(&self, node: u32, arm: u32, position: u32) -> u32 {
        self.enclosing[node as usize][arm as usize]
            .get(position as usize)
            .copied()
            .unwrap_or(0)
    }

    /// A routed `if`'s trampoline blocks, which open at its parent arm's start: a join block
    /// and one per routed arm. Zero for any other construct.
    fn trampoline_blocks(&self, node: u32) -> u32 {
        let data = &self.nodes[node as usize];
        if data.kind != Kind::If || !data.has_site {
            return 0;
        }
        1 + self.routed_arms(node).count() as u32
    }

    /// The arms of a construct that hold a site, by index.
    fn routed_arms(&self, node: u32) -> impl Iterator<Item = u32> + '_ {
        let arms = &self.nodes[node as usize].arms;
        (0..arms.len() as u32).filter(move |arm| self.arm_has_site(&arms[*arm as usize]))
    }

    fn arm_has_site(&self, arm: &Arm) -> bool {
        arm.items.iter().any(|item| match item {
            Item::Site(_) => true,
            Item::Node(child) => self.nodes[*child as usize].has_site,
        })
    }

    fn assign_depths(&mut self) {
        for node in 0..self.nodes.len() {
            let (before, after) = match self.nodes[node].parent {
                None => (0, WRAPPER_BLOCKS),
                Some((parent, arm, position)) => {
                    let base = self.arm_base[parent as usize][arm as usize];
                    let enclosing = self.enclosing_blocks(parent, arm, position);
                    (self.depth_before[parent as usize] + 1, base + enclosing + 1)
                }
            };
            self.depth_before[node] = before;
            self.depth_after[node] = after;
            for arm in 0..self.nodes[node].arms.len() {
                self.arm_base[node][arm] = after;
            }
        }
    }

    /// One check per group that has a route target.
    pub fn checks(&self) -> Vec<Check> {
        // The check sits at the group's innermost start, inside every route block of its arms.
        let mut depths: Vec<Option<u32>> = vec![None; self.group_count as usize];
        for node in 0..self.nodes.len() {
            for arm in 0..self.nodes[node].arms.len() {
                if self.targets[node][arm] == 0 {
                    continue;
                }
                let depth = self.arm_base[node][arm] + self.arm_blocks[node][arm] + 1;
                let slot = &mut depths[self.groups[node][arm] as usize];
                *slot = Some(slot.map_or(depth, |known| known.max(depth)));
            }
        }
        let mut checks: Vec<Option<Check>> = depths
            .iter()
            .map(|depth| {
                depth.map(|depth| Check {
                    entries: Vec::new(),
                    // `$trap` is the outermost wrapper; code directly inside it is at depth 1.
                    default: depth.saturating_sub(1),
                })
            })
            .collect();
        for node in 0..self.nodes.len() {
            for arm in 0..self.nodes[node].arms.len() {
                let group = self.groups[node][arm] as usize;
                let (Some(check), Some(depth)) = (checks[group].as_mut(), depths[group]) else {
                    continue;
                };
                self.arm_entries(node as u32, arm as u32, depth, &mut check.entries);
            }
        }
        checks.into_iter().flatten().collect()
    }

    /// The `br_table` entries of one arm's targets, for a check at absolute depth `depth`.
    fn arm_entries(&self, node: u32, arm: u32, depth: u32, entries: &mut Vec<u32>) {
        let base = self.arm_base[node as usize][arm as usize];
        let items = &self.nodes[node as usize].arms[arm as usize].items;
        for (position, item) in items.iter().enumerate() {
            if !self.is_target(item) {
                continue;
            }
            // Code directly inside an item's innermost route block is at this depth.
            let inner =
                base + self.enclosing_blocks(node, arm, position as u32) + self.item_blocks(item);
            match item {
                Item::Site(_) => entries.push(depth.saturating_sub(inner)),
                Item::Node(child) if self.nodes[*child as usize].kind == Kind::If => {
                    // The first routed arm's block is innermost.
                    for (rank, routed) in self.routed_arms(*child).enumerate() {
                        let sites = self.sites_under_arm(*child, routed);
                        let relative = depth.saturating_sub(inner.saturating_sub(rank as u32));
                        entries.extend(core::iter::repeat_n(relative, sites as usize));
                    }
                }
                Item::Node(child) => {
                    let sites = self.sites_under[*child as usize];
                    let relative = depth.saturating_sub(inner);
                    entries.extend(core::iter::repeat_n(relative, sites as usize));
                }
            }
        }
    }

    fn sites_under_arm(&self, node: u32, arm: u32) -> u32 {
        let items = &self.nodes[node as usize].arms[arm as usize].items;
        items
            .iter()
            .map(|item| match item {
                Item::Site(_) => 1,
                Item::Node(child) => self.sites_under[*child as usize],
            })
            .sum()
    }

    /// Arms that hold a site at any depth: V1b's count, one check per arm with no merging.
    pub fn unmerged_checks(&self) -> u32 {
        let arms = self.nodes.iter().flat_map(|node| node.arms.iter());
        arms.filter(|arm| self.arm_has_site(arm)).count() as u32
    }

    /// Nested-construct `$rw` blocks. A site's blocks are counted with its split call and a
    /// routed `if`'s with its trampolines.
    pub fn nested_targets(&self) -> u32 {
        (1..self.nodes.len())
            .filter(|node| {
                let data = &self.nodes[*node];
                data.has_site && !self.merged[*node] && data.kind != Kind::If
            })
            .count() as u32
    }

    /// Routed `if`s and their routed arms, which get trampolines.
    pub fn routed_ifs(&self) -> (u32, u32) {
        let routed = (0..self.nodes.len() as u32).filter(|node| {
            let data = &self.nodes[*node as usize];
            data.kind == Kind::If && data.has_site
        });
        routed.fold((0, 0), |(ifs, arms), node| {
            (ifs + 1, arms + self.routed_arms(node).count() as u32)
        })
    }

    /// Absolute depth of each site's post-call check, in site order.
    pub fn post_check_depths(&self) -> Vec<u32> {
        let mut depths = Vec::new();
        self.for_each_site(|node, arm, position, _| {
            let base = self.arm_base[node as usize][arm as usize];
            depths.push(base + self.enclosing_blocks(node, arm, position) + 1);
        });
        depths
    }

    /// Visits sites in textual order (the depth-first order site IDs follow).
    pub fn for_each_site(&self, mut visit: impl FnMut(u32, u32, u32, &Site)) {
        let mut stack: Vec<(u32, u32, u32)> = vec![(0, 0, 0)];
        while let Some((node, arm, position)) = stack.pop() {
            let arms = &self.nodes[node as usize].arms;
            let Some(items) = arms.get(arm as usize).map(|arm| &arm.items) else {
                continue;
            };
            let Some(item) = items.get(position as usize) else {
                if (arm as usize) + 1 < arms.len() {
                    stack.push((node, arm + 1, 0));
                }
                continue;
            };
            stack.push((node, arm, position + 1));
            match item {
                Item::Site(site) => visit(node, arm, position, site),
                Item::Node(child) => stack.push((*child, 0, 0)),
            }
        }
    }

    pub fn normalization(&self) -> Normalization {
        let mut counts = Normalization::default();
        self.for_each_site(|_, _, _, site| {
            if site.beneath.is_empty() {
                return;
            }
            counts.beneath_sites += 1;
            counts.beneath_values += site.beneath.len();
            if !site.results.is_empty() {
                counts.result_sites += 1;
                counts.result_values += site.results.len();
            }
        });
        for node in self.nodes.iter().filter(|node| node.has_site) {
            if !node.outer.is_empty() {
                counts.outer_constructs += 1;
                counts.outer_values += node.outer.len();
            }
            if !node.params.is_empty() {
                counts.param_constructs += 1;
                counts.param_values += node.params.len();
            }
            if node.kind == Kind::If {
                counts.routed_ifs += 1;
            }
        }
        for node in &self.nodes {
            for &(target, values) in &node.payload_catches {
                if self.handler_has_site(target) {
                    counts.payload_landings += 1;
                    counts.payload_values += values.len();
                }
            }
        }
        counts
    }

    /// Spill locals by type. Values beneath a site live in spill locals across that site, and the
    /// outer values of a construct with a site across every site inside it. Result spills,
    /// construct parameters and catch payloads are reloaded before the next site, so they only
    /// add declared locals.
    pub fn spills(&self) -> Spills {
        // Per node: the spilled values held while its body runs.
        let mut held = vec![Values::default(); self.nodes.len()];
        let mut spills = Spills::default();
        for node in 1..self.nodes.len() {
            let data = &self.nodes[node];
            let parent = data.parent.map_or(0, |(parent, _, _)| parent) as usize;
            held[node] = held[parent];
            if data.has_site {
                held[node] = held[node].plus(data.outer);
                spills.declared = spills.declared.max(held[node].plus(data.params));
            }
        }
        for node in &self.nodes {
            for &(target, values) in &node.payload_catches {
                if !self.handler_has_site(target) {
                    continue;
                }
                let parent = self.nodes[target as usize]
                    .parent
                    .map_or(0, |(parent, _, _)| parent);
                spills.declared = spills.declared.max(held[parent as usize].plus(values));
            }
        }
        self.for_each_site(|node, _, _, site| {
            let live = held[node as usize].plus(site.beneath);
            spills.live = spills.live.max(live);
            let results = if site.beneath.is_empty() {
                Values::default()
            } else {
                site.results
            };
            spills.declared = spills.declared.max(live.plus(results));
        });
        spills
    }

    /// Whether code after a catch target's `end`, in its parent arm, holds a site. Approximated
    /// by the parent arm's items after the target, so it can over-count.
    fn handler_has_site(&self, target: u32) -> bool {
        let Some((parent, arm, position)) = self.nodes[target as usize].parent else {
            return false;
        };
        let items = &self.nodes[parent as usize].arms[arm as usize].items;
        items
            .iter()
            .skip(position as usize + 1)
            .any(|item| match item {
                Item::Site(_) => true,
                Item::Node(child) => self.nodes[*child as usize].has_site,
            })
    }

    /// Distinct catch landings: every node a catch clause targets.
    pub fn catch_landings(&self, targets: &[u32]) -> u32 {
        let mut seen: Vec<u32> = targets
            .iter()
            .copied()
            .filter(|target| *target != 0)
            .collect();
        seen.sort_unstable();
        seen.dedup();
        seen.len() as u32
    }

    pub fn max_depth_before(&self) -> u32 {
        self.depth_before.iter().copied().max().unwrap_or(0)
    }

    pub fn max_depth_after(&self) -> u32 {
        let arms = (0..self.nodes.len())
            .flat_map(|node| (0..self.nodes[node].arms.len()).map(move |arm| (node, arm)));
        let route_regions = arms.map(|(node, arm)| {
            let check = u32::from(self.targets[node][arm] > 0);
            self.arm_base[node][arm] + self.arm_blocks[node][arm] + check
        });
        route_regions
            .chain(self.depth_after.iter().copied())
            .max()
            .unwrap_or(WRAPPER_BLOCKS)
    }

    /// Sites under each node. Children follow their parents in node order, so one backward
    /// pass sums every subtree.
    fn count_sites_under(&self) -> Vec<u32> {
        let mut counts = vec![0u32; self.nodes.len()];
        for node in (0..self.nodes.len()).rev() {
            let direct = self.nodes[node].arms.iter().flat_map(|arm| &arm.items);
            counts[node] += direct.filter(|item| matches!(item, Item::Site(_))).count() as u32;
            if let Some((parent, _, _)) = self.nodes[node].parent {
                counts[parent as usize] += counts[node];
            }
        }
        counts
    }

    /// The loop holding the most sites, and the routing checks it executes per iteration.
    pub fn hottest_loop(&self) -> Option<LoopRows> {
        let under = &self.sites_under;
        let hot = (0..self.nodes.len() as u32)
            .filter(|node| {
                self.nodes[*node as usize].kind == Kind::Loop && under[*node as usize] > 0
            })
            .max_by_key(|node| (under[*node as usize], core::cmp::Reverse(*node)))?;
        let paths = self.path_checks(hot);
        let mut merged = Vec::new();
        let mut unmerged = Vec::new();
        self.for_each_site(|node, arm, _, _| {
            if let Some((groups, arms)) =
                paths[node as usize].as_ref().map(|arms| arms[arm as usize])
            {
                merged.push(groups);
                unmerged.push(arms);
            }
        });
        Some(LoopRows {
            offset: self.nodes[hot as usize].offset,
            sites: under[hot as usize],
            dispatch_checks: self.dispatch_checks(hot),
            to_site: Distribution::of(&mut merged),
            to_site_unmerged: Distribution::of(&mut unmerged),
        })
    }

    /// Checks every iteration runs before it reaches a site: the loop body's group, then, down
    /// the case chain, the group of each `block` or `try_table` the iteration enters on its way.
    /// The chain is followed through the first item of each arm that holds a site, wherever it
    /// sits in the arm, so site-free code or constructs before it don't hide it.
    fn dispatch_checks(&self, hot: u32) -> u32 {
        let mut counted: Vec<u32> = Vec::new();
        let mut current = hot;
        loop {
            let group = self.groups[current as usize][0];
            if self.group_checks[group as usize] && !counted.contains(&group) {
                counted.push(group);
            }
            let first = self.nodes[current as usize].arms[0]
                .items
                .iter()
                .find(|item| self.holds_site(item));
            let Some(Item::Node(child)) = first else {
                break;
            };
            if !matches!(
                self.nodes[*child as usize].kind,
                Kind::Block | Kind::TryTable
            ) {
                break;
            }
            current = *child;
        }
        counted.len() as u32
    }

    fn holds_site(&self, item: &Item) -> bool {
        match item {
            Item::Site(_) => true,
            Item::Node(child) => self.nodes[*child as usize].has_site,
        }
    }

    /// For each arm inside `hot`: the distinct check groups and the arms on the route from the
    /// loop body down to it. A group is shared only by a parent arm and its merged child, so the
    /// groups on a path are contiguous and counting changes along it counts distinct groups.
    fn path_checks(&self, hot: u32) -> Vec<Option<Vec<(u32, u32)>>> {
        let mut paths: Vec<Option<Vec<(u32, u32)>>> = (0..self.nodes.len()).map(|_| None).collect();
        let loop_group = self.groups[hot as usize][0];
        paths[hot as usize] = Some(vec![(1, 1)]);
        for node in hot as usize + 1..self.nodes.len() {
            let Some((parent, parent_arm, _)) = self.nodes[node].parent else {
                continue;
            };
            let Some(parent_path) = paths[parent as usize].as_ref() else {
                continue;
            };
            let (groups, arms) = parent_path[parent_arm as usize];
            let parent_group = self.groups[parent as usize][parent_arm as usize];
            let arm_paths = (0..self.nodes[node].arms.len()).map(|arm| {
                let group = self.groups[node][arm];
                let new_group = group != parent_group && group != loop_group;
                (groups + u32::from(new_group), arms + 1)
            });
            paths[node] = Some(arm_paths.collect());
        }
        paths
    }
}

/// Minimum, median and maximum of a per-site count.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Distribution {
    pub min: u32,
    pub median: u32,
    pub max: u32,
}

impl Distribution {
    fn of(values: &mut [u32]) -> Distribution {
        values.sort_unstable();
        Distribution {
            min: values.first().copied().unwrap_or(0),
            median: values.get(values.len() / 2).copied().unwrap_or(0),
            max: values.last().copied().unwrap_or(0),
        }
    }
}

/// W0's per-iteration rows for the hottest loop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LoopRows {
    pub offset: u64,
    pub sites: u32,
    /// Checks every iteration runs before dispatch. More than one means code sits between `loop`
    /// and the case chain, or inside the chain, so the chain splits into several check groups.
    pub dispatch_checks: u32,
    /// Checks an iteration that goes to one site runs, over the sites in the loop.
    pub to_site: Distribution,
    /// The same without merging, one per arm (V1b's model).
    pub to_site_unmerged: Distribution,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn site(beneath: &[ValType], results: &[ValType]) -> Site {
        Site {
            beneath: Values::of(beneath.iter().copied()),
            results: Values::of(results.iter().copied()),
        }
    }

    /// `br_table` entries are relative to the check: one per site, and a nested target's sites
    /// all point at its `$rw`.
    #[test]
    fn entries_are_relative_and_per_site() {
        let mut builder = ShapeBuilder::default();
        builder.instruction();
        builder.open(Kind::Block, Values::default(), Values::default(), 0);
        builder.site(site(&[], &[]));
        builder.site(site(&[], &[]));
        builder.close();
        let shape = builder.finish();
        let checks = shape.checks();
        let entries: Vec<&[u32]> = checks
            .iter()
            .map(|check| check.entries.as_slice())
            .collect();
        // The body's check sees the block's `$rw` one level out; the block's check sees the first
        // site's `$rw` one level out and the second's past the first site's two blocks.
        assert_eq!(entries, [[1, 1], [1, 3]]);
        assert_eq!(checks[0].default, 4, "from depth 5 to `$trap`");
        assert_eq!(checks[1].default, 8);
    }

    /// A routed `if`'s trampoline arm blocks are its route targets and open at the parent arm's
    /// start; the `if` itself sits outside them.
    #[test]
    fn routed_if_targets_its_trampolines() {
        let mut builder = ShapeBuilder::default();
        builder.open(Kind::If, Values::default(), Values::default(), 0);
        builder.site(site(&[], &[]));
        builder.else_();
        builder.site(site(&[], &[]));
        builder.close();
        let shape = builder.finish();
        assert_eq!(shape.nested_targets(), 0);
        assert_eq!(shape.routed_ifs(), (1, 2));
        let checks = shape.checks();
        assert_eq!(
            checks[0].entries,
            [1, 2],
            "then arm innermost, else arm next"
        );
        // Wrappers, the join and two arm blocks, and the check's `if`.
        assert_eq!(shape.max_depth_after(), WRAPPER_BLOCKS + 3 + 1);
    }

    #[test]
    fn spills_live_across_sites_and_declared() {
        let mut builder = ShapeBuilder::default();
        builder.open(
            Kind::Block,
            Values::default(),
            Values::of([ValType::F64]),
            0,
        );
        builder.site(site(&[ValType::I64], &[ValType::I32]));
        builder.close();
        let spills = builder.finish().spills();
        assert_eq!(spills.live, Values::of([ValType::I64, ValType::F64]));
        assert_eq!(
            spills.declared,
            Values::of([ValType::I64, ValType::F64, ValType::I32])
        );
    }
}
