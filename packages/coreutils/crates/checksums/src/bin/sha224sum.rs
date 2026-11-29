mod upstream {
    uucore::bin!(uu_sha224sum);
}

fn main() {
    uucore::checksum::stdio::initialize();
    upstream::main();
}
