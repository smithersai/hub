use std::{env, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=GROVE_LIB_DIR");
    let lib = env::var_os("GROVE_LIB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../zig-out/lib"));
    println!(
        "cargo:rerun-if-changed={}",
        lib.join("libgrove.a").display()
    );
    println!("cargo:rustc-link-search=native={}", lib.display());
    println!("cargo:rustc-link-lib=static=grove");
    println!("cargo:rustc-link-lib=sqlite3");
}
