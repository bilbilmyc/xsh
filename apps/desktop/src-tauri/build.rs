fn main() {
    // Cargo's links metadata orders this after the native dependency build.
    // Stage the exact library for this target so Tauri's CLI and build script
    // package the same component for dev, release and --target builds.
    let library = std::path::PathBuf::from(
        std::env::var_os("DEP_XSH_RDP_NATIVE_LIBRARY")
            .expect("xsh-rdp must provide its bundled native library"),
    );
    println!("cargo:rerun-if-changed={}", library.display());
    let runtime = std::path::Path::new("native-runtime");
    std::fs::create_dir_all(runtime).expect("create native runtime staging directory");
    let destination = runtime.join(library.file_name().unwrap());
    // Another Cargo profile or feature set can replace this shared Tauri resource.
    // Write it with a fresh timestamp so Cargo detects that change on the next build.
    println!("cargo:rerun-if-changed={}", destination.display());
    let contents = std::fs::read(&library).expect("read bundled native RDP library");
    if std::fs::read(&destination).ok().as_ref() != Some(&contents) {
        std::fs::write(&destination, contents).expect("stage bundled native RDP library");
    }
    match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("macos") => println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path"),
        // Cargo runs from target/<profile>; the Linux packages install xsh
        // in /usr/bin and its private FreeRDP adapter in /usr/lib/xsh.
        Ok("linux") => println!("cargo:rustc-link-arg=-Wl,-rpath,$ORIGIN/../lib/xsh:$ORIGIN"),
        _ => {}
    }
    tauri_build::build()
}
