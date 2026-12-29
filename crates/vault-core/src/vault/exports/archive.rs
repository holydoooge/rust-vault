//! Stream a selection directly into a non-seekable ZIP. Neither the ZIP nor the
//! exported files ever need a plaintext staging directory on the vault host.
use super::{sanitize_fs_component, ExportFileTask, ExportFolderNode};
use crate::blob::decrypt_to_writer;
use crate::error::{VaultError, VaultResult};
use crate::models::EntryKind;
use crate::names::Names;
use crate::vault::VaultManager;
use std::collections::HashSet;
use std::io::{Seek, Write};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

impl VaultManager {
    /// Check the requested IDs before handing control to the browser. Only IDs
    /// are retained for the GET. The live selection is resolved again on use.
    pub(crate) fn download_name(
        &self,
        files: &[String],
        folders: &[String],
        requested_at: chrono::NaiveDateTime,
    ) -> VaultResult<String> {
        match (files, folders) {
            ([], []) => Err(VaultError::InvalidInput(
                "请先选择要下载的文件或文件夹".into(),
            )),
            ([id], []) => {
                let entry = self.get_file_entry(id)?;
                if entry.deleted_at.is_some() {
                    return Err(VaultError::NotFound(id.clone()));
                }
                Ok(sanitize_fs_component(&entry.name, "download"))
            }
            ([], [id]) => self.read_index(|index| {
                index
                    .folders
                    .iter()
                    .find(|f| f.id == *id && f.deleted_at.is_none())
                    .map(|f| format!("{}.zip", sanitize_fs_component(&f.name, "RustVault")))
                    .ok_or_else(|| VaultError::NotFound(id.clone()))
            })?,
            _ => self.read_index(|index| {
                let mut wanted_files: HashSet<_> = files.iter().collect();
                let mut wanted_folders: HashSet<_> = folders.iter().collect();
                for entry in &index.files {
                    if entry.deleted_at.is_none() {
                        wanted_files.remove(&entry.id);
                    }
                }
                for entry in &index.folders {
                    if entry.deleted_at.is_none() {
                        wanted_folders.remove(&entry.id);
                    }
                }
                if !wanted_files.is_empty() || !wanted_folders.is_empty() {
                    return Err(VaultError::NotFound("部分文件或文件夹已不存在".into()));
                }
                Ok(requested_at
                    .format("RustVault_%Y-%m-%d_%H-%M-%S.zip")
                    .to_string())
            })?,
        }
    }

    pub(crate) fn write_download_zip(
        &self,
        files: &[String],
        folders: &[String],
        output: impl Write,
    ) -> VaultResult<()> {
        let plan = self.plan_export(files, folders)?;
        let key = self.copy_file_wrap_key()?;
        let mut archive = ZipWriter::new_stream(output);
        write_directory(
            &mut archive,
            &key,
            "",
            &plan.root_folders,
            &plan.standalone_files,
        )?;
        archive.finish().map_err(std::io::Error::from)?.flush()?;
        Ok(())
    }
}

fn write_directory<W: Write + Seek>(
    archive: &mut ZipWriter<W>,
    key: &[u8; 32],
    prefix: &str,
    folders: &[ExportFolderNode],
    files: &[ExportFileTask],
) -> VaultResult<()> {
    // One shared, case-insensitive namespace *after* sanitizing each component.
    // A search can select like-named files from otherwise unrelated folders.
    let mut names = Names::default();
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for folder in folders {
        let safe = sanitize_fs_component(&folder.name, "exported_folder");
        let name = names.claim(None, &safe, EntryKind::Folder);
        let dir = format!("{prefix}{name}/");
        archive
            .add_directory(&dir, options)
            .map_err(std::io::Error::from)?;
        write_directory(archive, key, &dir, &folder.subfolders, &folder.files)?;
    }
    for file in files {
        let safe = sanitize_fs_component(&file.name, "exported_file");
        let name = names.claim(None, &safe, EntryKind::File);
        archive
            .start_file(
                format!("{prefix}{name}"),
                options.large_file(file.size >= u32::MAX as u64),
            )
            .map_err(std::io::Error::from)?;
        let written = decrypt_to_writer(&file.blob_path, key, &mut *archive)?;
        if written != file.size {
            return Err(VaultError::Crypto("文件长度与索引不符".into()));
        }
    }
    Ok(())
}
