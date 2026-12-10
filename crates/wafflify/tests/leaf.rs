//! Which leaf `analyze` resolves, and whether the transform takes it.

use wafflify::{AnalyzeOptions, analyze};

const SUSPEND_IMPORT: &str = r#"(module
  (import "wafflify" "suspend" (func $yield))
  (func $f call $yield))"#;

const SUSPEND_NAMED_FUNCTION: &str = r#"(module
  (func $wafflify.suspend)
  (func $f call $wafflify.suspend))"#;

fn resolve(wat: &str, leaf: Option<&str>) -> (Option<(u32, String)>, bool) {
    let bytes = wat::parse_str(wat).expect("the fixture is valid text");
    let analysis = analyze(&bytes, &AnalyzeOptions::input(leaf.map(String::from)))
        .expect("the fixture is admitted");
    let resolved = analysis
        .leaf
        .as_ref()
        .map(|leaf| (leaf.function, leaf.name.clone()));
    (resolved, analysis.leaf_is_suspend())
}

fn suspend() -> Option<(u32, String)> {
    Some((0, String::from("wafflify.suspend")))
}

#[test]
fn the_suspend_import_is_the_transform_leaf_however_it_is_named() {
    assert_eq!(resolve(SUSPEND_IMPORT, None), (suspend(), true));
    assert_eq!(
        resolve(SUSPEND_IMPORT, Some("wafflify.suspend")),
        (suspend(), true)
    );
    assert_eq!(resolve(SUSPEND_IMPORT, Some("yield")), (suspend(), true));
}

#[test]
fn other_leaves_are_not_the_transform_leaf() {
    assert_eq!(
        resolve(SUSPEND_IMPORT, Some("f")),
        (Some((1, String::from("f"))), false)
    );
    let named = Some((0, String::from("wafflify.suspend")));
    assert_eq!(
        resolve(SUSPEND_NAMED_FUNCTION, Some("wafflify.suspend")),
        (named, false)
    );
    assert_eq!(resolve(SUSPEND_NAMED_FUNCTION, None), (None, false));
}
