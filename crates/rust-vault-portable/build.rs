use std::{env, fs, io, path::PathBuf};

use ico::{IconDir, IconDirEntry, IconImage, ResourceType};
use resvg::{tiny_skia, usvg};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed=portable.svg");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let svg = usvg::Tree::from_data(include_bytes!("portable.svg"), &usvg::Options::default())?;

    // Rasterize the same paths at each Windows scale. The tray and title bar
    // also need straight (non-premultiplied) RGBA for the runtime window icon.
    let mut icons = IconDir::new(ResourceType::Icon);
    for size in [16, 20, 24, 32, 40, 48, 64, 96, 128, 256] {
        let mut pixels = tiny_skia::Pixmap::new(size, size).unwrap();
        let scale = size as f32 / svg.size().width();
        resvg::render(
            &svg,
            tiny_skia::Transform::from_scale(scale, scale),
            &mut pixels.as_mut(),
        );
        let image = IconImage::read_png(io::Cursor::new(pixels.encode_png()?))?;
        if size == 128 {
            fs::write(out.join("portable.rgba"), image.rgba_data())?;
        }
        icons.add_entry(IconDirEntry::encode(&image)?);
    }
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let icon = out.join("portable.ico");
        icons.write(fs::File::create(&icon)?)?;
        tauri_winres::WindowsResource::new()
            .set("ProductName", "RustVault Portable")
            .set_icon_with_id(icon.to_str().unwrap(), "32512")
            .set_manifest(r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
              <dependency><dependentAssembly>
                <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls"
                  version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*" />
              </dependentAssembly></dependency>
            </assembly>"#)
            .compile_for_everything()?;
    }
    Ok(())
}
