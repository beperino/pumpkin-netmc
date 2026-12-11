// wasm threads keep their stack in linear memory and an overflow silently corrupts the heap,
// so give the main thread the same room a native build has. Other threads: see main.rs.
fn main() {
    if std::env::var("CARGO_CFG_TARGET_FAMILY").as_deref() == Ok("wasm") {
        println!("cargo:rustc-link-arg-bins=-zstack-size=16777216");
        // Shared memory defaults to a 1 GB cap, and ~40 threads x 16 MB stacks plus the world
        // ran out (allocation failure under load). Not above 2 GB: pointers reach the JS host as
        // signed i32, so higher addresses would break it. Browsers commit only what is used.
        println!("cargo:rustc-link-arg-bins=--max-memory=2147483648");
    }
}
