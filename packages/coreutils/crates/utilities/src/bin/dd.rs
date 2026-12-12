#[path = "../stdio.rs"]
mod stdio;

mod upstream {
    uucore::bin_inner!(uu_dd, {
        crate::stdio::finish("dd");
    });
}

fn main() {
    stdio::initialize();
    upstream::main();
}
