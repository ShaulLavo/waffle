#[path = "../stdio.rs"]
mod stdio;

mod upstream {
    uucore::bin_inner!(uu_head, {
        crate::stdio::finish("head");
    });
}

fn main() {
    stdio::initialize();
    upstream::main();
}
