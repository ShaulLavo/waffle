mod upstream {
    uucore::bin!(uu_sha256sum);
}

fn main() {
    uucore::checksum::stdio::initialize();
    upstream::main();
}
