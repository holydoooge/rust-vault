fn main() {
    // Track rebuilt assets even when only the frontend changed.
    #[cfg(feature = "embedded-ui")]
    println!("cargo:rerun-if-changed=../../ui/dist");

    #[cfg(target_os = "windows")]
    {
        // Additional Windows SDK libraries required when statically linking FFmpeg
        // with Windows Media Foundation (`h264_mf`), DXVA/D3D, and GDI/Shell codecs.
        for lib in [
            "mfplat", "mfuuid", "strmiids", "oleaut32", "shlwapi", "advapi32", "gdi32", "vfw32",
        ] {
            println!("cargo:rustc-link-lib={lib}");
        }
    }
}
