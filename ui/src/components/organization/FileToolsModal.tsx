import { useMemo, useState } from "react";
import { Copy, Files, FolderSearch, LayoutGrid, Pencil, SlidersHorizontal } from "lucide-react";
import { TabbedDialog } from "../TabbedDialog";
import { useI18n } from "../../i18n";
import { buildFolderMoveOptions } from "../../folderPaths";
import type { FolderEntry, RenameChange } from "../../types";
import { BrowsingPreferences, type PreferenceProps } from "../BrowsingPreferences";
import { RenamePanel } from "./RenamePanel";
import type { DuplicateSession } from "./duplicateReview";
import { DuplicatePanel } from "./DuplicatePanel";
import { SpacePanel } from "./SpacePanel";
import type { LocateFile } from "./panel";

export type FileToolsRequest = { type: "tools" } | { type: "rename"; entries: RenameChange[] };

interface Props extends PreferenceProps {
  request: FileToolsRequest;
  duplicateSession?: DuplicateSession;
  onScanChanged?: (message: string) => void;
  allFolders: FolderEntry[];
  readOnly: boolean;
  onClose: () => void;
  onLocate?: LocateFile;
  onChanged: (message: string) => void;
}

const tabs = [
  { id: "duplicates", label: "duplicates.title", icon: Copy },
  { id: "space", label: "space.title", icon: LayoutGrid },
  { id: "repair", label: "repair.title", icon: Files },
  { id: "display", label: "display.title", icon: SlidersHorizontal },
] as const;

export function FileToolsModal({ request, allFolders, readOnly, onClose, onChanged, onLocate, duplicateSession, onScanChanged, ...prefs }: Props) {
  const { t } = useI18n();
  const [tab, setTab] = useState<(typeof tabs)[number]["id"]>("duplicates");
  const [busy, setBusy] = useState(false);
  const missing = t("modal.moveMissingParent");
  const folderPath = useMemo(() => {
    // Most visits only change preferences or find no matches.
    let paths: Map<string, string> | undefined;
    return (id: string | null) => {
      if (id === null) return "/";
      paths ??= new Map(buildFolderMoveOptions(allFolders, missing).map((o) =>
        [o.folder.id, o.shortId ? `${o.fullPath} ${o.shortId}` : o.fullPath]));
      return paths.get(id) ?? `/${missing}`;
    };
  }, [allFolders, missing]);

  const props = { readOnly, folderPath, busy, setBusy, onChanged };
  if (request.type === "rename") return (
    <TabbedDialog icon={Pencil} title={t("rename.batch")} busy={busy} onClose={onClose}>
      <RenamePanel {...props} entries={request.entries} />
    </TabbedDialog>
  );

  return (
    <TabbedDialog icon={FolderSearch} title={t("tools.title")} active={tab}
      tabs={tabs.map(item => ({ ...item, label: t(item.label) }))} onSelect={setTab}
      busy={busy} onClose={onClose}>
      <DuplicatePanel {...props} session={duplicateSession} onChanged={onScanChanged ?? onChanged}
        visible={tab === "duplicates"} thumbnails={prefs.library.fileThumbnails} onLocate={onLocate} />
      {tab === "space" && <SpacePanel folderPath={folderPath} onLocate={onLocate} />}
      {tab === "repair" && <RenamePanel {...props} />}
      {tab === "display" && (
        <div className="w-full max-w-4xl mx-auto">
          <BrowsingPreferences {...prefs} />
        </div>
      )}
    </TabbedDialog>
  );
}
