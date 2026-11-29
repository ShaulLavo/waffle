mod upstream {
    uucore::bin!(uu_b2sum);
}

fn main() {
    uucore::checksum::stdio::initialize();
    upstream::main();
}
