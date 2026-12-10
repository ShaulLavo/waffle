//! The instrumented closure (S4 §4.3): the functions that can reach the suspend leaf.
//!
//! The fixpoint runs backwards from the leaf over direct calls and over indirect calls. An
//! indirect call reaches a table entry only when the entry's type matches the call's type.
//!
//! Tables are static under admission, so each table's initializer and its active element
//! segments give the complete candidate set:
//! - no table is imported or exported, and no entry reads an imported global;
//! - `table.set`, `table.fill`, `table.grow`, `table.copy` and `table.init` are rejected, so no
//!   `ref.func` value, global or passive segment reaches a table at run time;
//! - an element expression or table initializer that reads a global contributes the functions of
//!   that global's initializer.
//!
//! `call_ref` is resolved the same way against every function a `ref.func`, a global or table
//! initializer or an element segment names, and every exported function, which the host can hand
//! back as a `funcref`.
//!
//! Matching is by canonical type identity ([`Refinement::Canonical`]): `call_indirect` compares
//! function types structurally, so two type indices with the same signature match. Comparing
//! type indices ([`Refinement::TypeIndex`]) under-approximates the closure whenever a module
//! declares one signature twice. It is computed only so the report can show the difference, as
//! is [`Refinement::Asyncify`], Binaryen's rule that every indirect call reaches the leaf.

use crate::module::{Callee, Module, REFERENCED_FUNCTIONS};
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::vec;
use alloc::vec::Vec;
use wasmparser::types::CoreTypeId;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refinement {
    /// Every indirect call reaches the leaf.
    Asyncify,
    /// An indirect call reaches entries whose declared type index equals the call's.
    TypeIndex,
    /// An indirect call reaches entries whose type is canonically equal to the call's.
    Canonical,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum TypeKey {
    Index(u32),
    Canonical(CoreTypeId),
}

/// Calls in closure functions, split by whether they are sites (§4.4).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SiteCounts {
    pub direct: u32,
    pub indirect: u32,
    /// Calls in closure functions whose callee can't reach the leaf. They stay untouched.
    pub left_alone: u32,
}

pub struct Closure {
    refinement: Refinement,
    leaf: u32,
    /// Per function index: whether it reaches the leaf (the leaf itself included).
    reaches: Vec<bool>,
    /// Table and type keys with at least one reaching candidate.
    reaching_keys: BTreeSet<(u32, TypeKey)>,
}

/// Call edges reversed, so the fixpoint walks from a callee to its callers.
struct Callers {
    direct: Vec<Vec<u32>>,
    /// Indirect callers per (table, type key) they dispatch through.
    indirect: BTreeMap<(u32, TypeKey), Vec<u32>>,
    /// Every function with an indirect call, for [`Refinement::Asyncify`].
    indirect_functions: Vec<u32>,
    /// The (table, type key) slots each function fills.
    memberships: BTreeMap<u32, Vec<(u32, TypeKey)>>,
}

impl Callers {
    fn new(module: &Module<'_>, refinement: Refinement) -> Callers {
        let imported = module.imported_functions();
        let key = |type_index: u32, function: Option<u32>| {
            type_key(module, refinement, type_index, function)
        };
        let mut callers = Callers {
            direct: vec![Vec::new(); module.function_count() as usize],
            indirect: BTreeMap::new(),
            indirect_functions: Vec::new(),
            memberships: BTreeMap::new(),
        };
        for (defined, calls) in module.calls.iter().enumerate() {
            let caller = imported + defined as u32;
            for call in calls {
                callers.add_call(caller, call.callee, &key);
            }
        }
        let tables = module
            .table_members
            .iter()
            .enumerate()
            .map(|(table, members)| (table as u32, members));
        for (table, members) in tables.chain([(REFERENCED_FUNCTIONS, &module.referenced)]) {
            for &member in members {
                let Some(&member_type) = module.function_types.get(member as usize) else {
                    continue;
                };
                let member_key = key(member_type, Some(member));
                let slots = callers.memberships.entry(member).or_default();
                slots.push((table, member_key));
            }
        }
        callers
    }

    fn add_call(
        &mut self,
        caller: u32,
        callee: Callee,
        key: &impl Fn(u32, Option<u32>) -> TypeKey,
    ) {
        match callee {
            Callee::Direct(callee) => {
                if let Some(list) = self.direct.get_mut(callee as usize) {
                    list.push(caller);
                }
            }
            Callee::Indirect { type_index, table } => {
                self.indirect_functions.push(caller);
                let entry = self.indirect.entry((table, key(type_index, None)));
                entry.or_default().push(caller);
            }
        }
    }
}

/// The fixpoint's state: which functions reach the leaf, and which are still to visit.
struct Reaching {
    reaches: Vec<bool>,
    worklist: Vec<u32>,
}

impl Reaching {
    fn mark(&mut self, function: u32) {
        let Some(slot) = self.reaches.get_mut(function as usize) else {
            return;
        };
        if !*slot {
            *slot = true;
            self.worklist.push(function);
        }
    }

    fn mark_all(&mut self, functions: &[u32]) {
        for &function in functions {
            self.mark(function);
        }
    }
}

impl Closure {
    pub fn compute(module: &Module<'_>, leaf: u32, refinement: Refinement) -> Closure {
        let mut callers = Callers::new(module, refinement);
        let mut state = Reaching {
            reaches: vec![false; module.function_count() as usize],
            worklist: Vec::new(),
        };
        let mut reaching_keys = BTreeSet::new();
        state.mark(leaf);
        if refinement == Refinement::Asyncify {
            state.mark_all(&callers.indirect_functions);
        }
        while let Some(function) = state.worklist.pop() {
            state.mark_all(&callers.direct[function as usize]);
            let Some(keys) = callers.memberships.get(&function) else {
                continue;
            };
            for table_key in keys {
                // Each key's callers are marked once, the first time any candidate reaches.
                if let Some(indirect) = callers.indirect.remove(table_key) {
                    reaching_keys.insert(*table_key);
                    state.mark_all(&indirect);
                }
            }
        }
        Closure {
            refinement,
            leaf,
            reaches: state.reaches,
            reaching_keys,
        }
    }

    pub fn leaf(&self) -> u32 {
        self.leaf
    }

    /// Whether a function is instrumented: it reaches the leaf and is not the leaf.
    pub fn contains(&self, function: u32) -> bool {
        function != self.leaf
            && self
                .reaches
                .get(function as usize)
                .copied()
                .unwrap_or(false)
    }

    /// Number of instrumented functions.
    pub fn len(&self) -> u32 {
        let reaching = self.reaches.iter().filter(|reaches| **reaches).count() as u32;
        reaching.saturating_sub(1)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Instrumented functions in index order.
    pub fn functions(&self) -> impl Iterator<Item = u32> + '_ {
        (0..self.reaches.len() as u32).filter(|function| self.contains(*function))
    }

    /// Whether a call in a closure function is a site: its callee may reach the leaf.
    pub fn is_site(&self, module: &Module<'_>, callee: Callee) -> bool {
        match callee {
            Callee::Direct(function) => self
                .reaches
                .get(function as usize)
                .copied()
                .unwrap_or(false),
            Callee::Indirect { .. } if self.refinement == Refinement::Asyncify => true,
            Callee::Indirect { type_index, table } => {
                let key = type_key(module, self.refinement, type_index, None);
                self.reaching_keys.contains(&(table, key))
            }
        }
    }

    pub fn site_counts(&self, module: &Module<'_>) -> SiteCounts {
        let mut counts = SiteCounts::default();
        let imported = module.imported_functions();
        for function in self.functions() {
            let calls = module.calls.get((function - imported) as usize);
            for call in calls.into_iter().flatten() {
                let site = self.is_site(module, call.callee);
                match (site, call.callee) {
                    (false, _) => counts.left_alone += 1,
                    (true, Callee::Direct(_)) => counts.direct += 1,
                    (true, Callee::Indirect { .. }) => counts.indirect += 1,
                }
            }
        }
        counts
    }
}

/// The key a call type or a table member matches under one refinement. A call passes its type
/// index; a member passes its own declared type index and its function index.
fn type_key(
    module: &Module<'_>,
    refinement: Refinement,
    type_index: u32,
    function: Option<u32>,
) -> TypeKey {
    // The scan rejects out-of-range indices, so the fallback to the index is never taken.
    let canonical = match function {
        Some(function) => module.function_type_id(function),
        None => module.type_id(type_index),
    };
    match (refinement, canonical) {
        (Refinement::Canonical, Some(id)) => TypeKey::Canonical(id),
        _ => TypeKey::Index(type_index),
    }
}
