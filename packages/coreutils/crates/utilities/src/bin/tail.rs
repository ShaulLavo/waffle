#[path = "../stdio.rs"]
mod stdio;

mod upstream {
    uucore::bin_inner!(uu_tail, {
        crate::stdio::finish("tail");
    });
}

fn main() {
    stdio::initialize();
    upstream::main();
}
