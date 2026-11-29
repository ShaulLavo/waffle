#[path = "../stdio.rs"]
mod stdio;

mod upstream {
    uucore::bin_inner!(uu_mkdir, {
        crate::stdio::finish("mkdir");
    });
}

fn main() {
    stdio::initialize();
    upstream::main();
}
