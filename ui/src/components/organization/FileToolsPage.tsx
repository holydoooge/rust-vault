import type { ReactNode } from "react";
import { Copy, Files, LayoutGrid, SlidersHorizontal } from "lucide-react";
import { useI18n } from "../../i18n";
import type { FolderEntry } from "../../types";
import type { FileToolTab } from "../../webRoute";
import { BrowsingPreferences, type PreferenceProps } from "../BrowsingPreferences";
import { TabbedPage } from "../TabbedPage";
import type { DuplicateSession } from "./duplicateReview";
import { DuplicatePanel } from "./DuplicatePanel";
import { RenamePanel } from "./RenamePanel";
import { SpacePanel } from "./SpacePanel";
import { useFolderPath, type LocateFile, type PanelProps } from "./panel";

interface Props extends PreferenceProps, Omit<PanelProps, "folderPath"> {
  visible?: boolean;
  notices?: ReactNode;
  tab: FileToolTab;
  onSelect: (tab: FileToolTab) => void;
  duplicateSession?: DuplicateSession;
  allFolders: FolderEntry[];
  onLocate: LocateFile;
}

const tabs = [
  { id: "space", label: "space.title", icon: LayoutGrid },
  { id: "duplicates", label: "duplicates.title", icon: Copy },
  { id: "repair", label: "repair.title", icon: Files },
  { id: "display", label: "display.title", icon: SlidersHorizontal },
] as const;

export function FileToolsPage({ visible, tab, onSelect, notices, allFolders, duplicateSession, onLocate,
  library, updateLibrary, ...actions }: Props) {
  const { t } = useI18n();
  const folderPath = useFolderPath(allFolders);

  return (
    <TabbedPage visible={visible} label={t("tools.title")} active={tab} busy={actions.busy} onSelect={onSelect} notices={notices}
      tabs={tabs.map(item => ({ ...item, label: t(item.label) }))}>
      <DuplicatePanel {...actions} folderPath={folderPath} session={duplicateSession}
        visible={tab === "duplicates"} thumbnails={library.fileThumbnails} onLocate={onLocate} />
      {tab === "space" && <SpacePanel folderPath={folderPath} onLocate={onLocate} />}
      {tab === "repair" && <RenamePanel {...actions} folderPath={folderPath} />}
      {tab === "display" && (
        <div className="w-full max-w-4xl mx-auto">
          <BrowsingPreferences library={library} updateLibrary={updateLibrary} />
        </div>
      )}
    </TabbedPage>
  );
}
