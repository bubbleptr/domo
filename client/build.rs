// `DOMO_ROOT` and `DOMO_BUN` are baked into the binary (`domod::BAKED`); rebuild when they change.
fn main() {
    println!("cargo:rerun-if-env-changed=DOMO_ROOT");
    println!("cargo:rerun-if-env-changed=DOMO_BUN");
}
