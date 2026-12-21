import { useId, useLayoutEffect, useRef } from "react";
import { Copy, Files, LayoutGrid, SlidersHorizontal } from "lucide-react";
import { useI18n } from "../../i18n";
import type { FolderEntry } from "../../types";
import type { FileToolTab } from "../../webRoute";
import { BrowsingPreferences, type PreferenceProps } from "../BrowsingPreferences";
import { TabStrip } from "../TabStrip";
import type { DuplicateSession } from "./duplicateReview";
import { DuplicatePanel } from "./DuplicatePanel";
import { RenamePanel } from "./RenamePanel";
import { SpacePanel } from "./SpacePanel";
import { useFolderPath, type LocateFile, type PanelProps } from "./panel";

interface Props extends PreferenceProps, Omit<PanelProps, "folderPath"> {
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

export function FileToolsPage({ tab, onSelect, allFolders, duplicateSession, onLocate,
  library, updateLibrary, ...actions }: Props) {
  const { t } = useI18n();
  const id = useId();
  const body = useRef<HTMLDivElement>(null);
  const folderPath = useFolderPath(allFolders);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [tab]);

  return (
    <>
      <TabStrip page id={id} label={t("tools.title")} active={tab} busy={actions.busy} onSelect={onSelect}
        tabs={tabs.map(item => ({ ...item, label: t(item.label) }))} />
      <div id={`${id}-body`} ref={body} role="tabpanel" aria-labelledby={`${id}-${tab}`}
        className="rv-tools-body flex flex-col flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-contain p-3 @min-[700px]:p-5 gap-3">
        <DuplicatePanel {...actions} folderPath={folderPath} session={duplicateSession}
          visible={tab === "duplicates"} thumbnails={library.fileThumbnails} onLocate={onLocate} />
        {tab === "space" && <SpacePanel folderPath={folderPath} onLocate={onLocate} />}
        {tab === "repair" && <RenamePanel {...actions} folderPath={folderPath} />}
        {tab === "display" && (
          <div className="w-full max-w-4xl mx-auto">
            <BrowsingPreferences library={library} updateLibrary={updateLibrary} />
          </div>
        )}
      </div>
    </>
  );
}
