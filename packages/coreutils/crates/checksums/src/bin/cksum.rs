mod upstream {
    uucore::bin!(uu_cksum);
}

fn main() {
    uucore::checksum::stdio::initialize();
    upstream::main();
}
