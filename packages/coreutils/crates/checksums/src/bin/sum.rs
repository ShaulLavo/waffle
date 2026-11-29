mod upstream {
    uucore::bin!(uu_sum);
}

fn main() {
    uucore::checksum::stdio::initialize();
    upstream::main();
}
