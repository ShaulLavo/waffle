#[path = "../stdio.rs"]
mod stdio;

mod upstream {
    uucore::bin_inner!(uu_seq, {
        crate::stdio::finish("seq");
    });
}

fn main() {
    stdio::initialize();
    upstream::main();
}
