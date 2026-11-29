mod upstream {
    uucore::bin!(uu_sha512sum);
}

fn main() {
    uucore::checksum::stdio::initialize();
    upstream::main();
}
