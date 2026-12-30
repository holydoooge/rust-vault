# Signed Windows updates

The desktop app queries the [latest GitHub release](https://github.com/holydoooge/rust-vault/releases/latest) only after a manual check or an opt-in startup check. It uses the public [releases API](https://docs.github.com/en/rest/releases/releases#get-the-latest-release). The installed and portable launchers share the update code and public key. The LAN WebUI has no update API.

## Prepare an official release

Use PowerShell 7.2 or newer on the Windows publisher account. Build from the release commit and use a new tag of the form `vMAJOR.MINOR.PATCH`. Put these three files under `target/releases/v<version>/` with the actual version substituted.

- `RustVault-<version>-source.zip`
- `RustVault-<version>-windows-x64-setup.exe`
- `RustVault-<version>-windows-x64-portable.zip`

Run this command to calculate or verify the checksums and sign them locally. Its output is the exact list of five public attachments.

```powershell
$assets = @(./scripts/prepare-update.ps1)
```

To sign and create a **draft** in one step after pushing the tag, supply a reviewed release notes file. The script checks the remote tag, signs the assets if needed and stages them using the GitHub CLI. Review the draft before publishing. An existing signature must match the checksum list.

```powershell
./scripts/prepare-update.ps1 -DraftNotes .\RELEASE.md
```

Keep the four entries in the portable archive directly under `RustVault-Portable/`. Include `RustVault-Portable.exe`, `README-Windows.txt`, `COPYING.txt` and `THIRD-PARTY-NOTICES.txt`. Exclude `Data`, custom vaults, machine configuration and private keys. Never replace already published assets under the same tag.

## Trust and recovery

The updater verifies the exact bytes of `SHA256SUMS.txt` against the detached 64-byte `SHA256SUMS.txt.sig` with ECDSA P-256, SHA-256 and the IEEE P1363 format. The checksum list uses ASCII, LF, lowercase hashes and two spaces before each versioned filename. The selected entry must match the requested edition, the [GitHub asset digest](https://docs.github.com/en/rest/releases/assets#get-a-release-asset) and the downloaded file. This signature is independent of Windows Authenticode.

Only `src-tauri/update-public-key.hex` belongs in Git. The signing script stores the private key in `%LOCALAPPDATA%\RustVault-Release\update-p256.dpapi`, outside the application, protected by [Windows DPAPI for the publishing user](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.protecteddata.protect). Keep a recoverable backup of that Windows profile. Copying the encrypted file by itself to a new account is insufficient. Losing the signing identity requires a manual upgrade to a build with a new trusted key.

For a separate distribution, configure its own repository URLs and initialize its own signing identity before the first build. `./scripts/prepare-update.ps1 -Initialize` refuses to overwrite an existing public or private key. Never run it as a routine release step.

## 中文发布说明

在原 Windows 发布账户下，准备好同一版本的完整源码、安装版和独立便携 ZIP 后运行 `./scripts/prepare-update.ps1`。脚本会核对或生成 `SHA256SUMS.txt`，生成并验证 `SHA256SUMS.txt.sig`。使用 `-DraftNotes` 参数可自动签名并将五个附件上传至 GitHub 草稿。发布前核对标签、附件和说明。

项目只包含公钥。本机签名私钥由 Windows DPAPI 绑定发布账户，存放在 `%LOCALAPPDATA%\RustVault-Release\update-p256.dpapi`。请保留可恢复的 Windows 用户配置备份。只复制密钥文件到新账户无法恢复签名能力。私钥丢失时，已安装的客户端需要手动升级一次才能信任新公钥。更新签名独立于 Windows 可执行文件的数字签名。
