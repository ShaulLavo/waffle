mod upstream {
    uucore::bin!(uu_sha1sum);
}

fn main() {
    uucore::checksum::stdio::initialize();
    upstream::main();
}
