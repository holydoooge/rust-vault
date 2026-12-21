import { useState } from "react";
import { Pencil } from "lucide-react";
import { useI18n } from "../../i18n";
import type { FolderEntry, RenameChange } from "../../types";
import { TabbedDialog } from "../TabbedDialog";
import { RenamePanel } from "./RenamePanel";
import { useFolderPath } from "./panel";

interface Props {
  entries: RenameChange[];
  allFolders: FolderEntry[];
  onClose: () => void;
  onChanged: (message: string) => void;
}

export function BatchRenameDialog({ entries, allFolders, onClose, onChanged }: Props) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const folderPath = useFolderPath(allFolders);
  return (
    <TabbedDialog icon={Pencil} title={t("rename.batch")} busy={busy} onClose={onClose}>
      <RenamePanel entries={entries} folderPath={folderPath} busy={busy} setBusy={setBusy}
        readOnly={false} onChanged={onChanged} />
    </TabbedDialog>
  );
}
