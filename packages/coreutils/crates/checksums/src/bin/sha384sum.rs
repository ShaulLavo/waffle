mod upstream {
    uucore::bin!(uu_sha384sum);
}

fn main() {
    uucore::checksum::stdio::initialize();
    upstream::main();
}
