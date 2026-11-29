#[path = "../stdio.rs"]
mod stdio;

mod upstream {
    uucore::bin_inner!(uu_cat, {
        crate::stdio::finish("cat");
    });
}

fn main() {
    stdio::initialize();
    upstream::main();
}
