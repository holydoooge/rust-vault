import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { useI18n, type TranslationKey } from "../i18n";
import type { SortDirection, SortField } from "../sorting";
import { formatBytes, formatDate } from "../utils";
import { OptionMenu } from "./OptionMenu";

interface SortProps {
  field: SortField;
  dir: SortDirection;
  trash: boolean;
  showKind: boolean;
  onSort: (next: SortField) => void;
}

const labels: Record<SortField, TranslationKey> = {
  name: "toolbar.sortName",
  size: "toolbar.sortSize",
  kind: "toolbar.sortKind",
  updated_at: "toolbar.sortUpdatedAt",
  created_at: "toolbar.sortCreatedAt",
  deleted_at: "toolbar.sortDeletedAt",
};

function useOptions({ trash, showKind }: Pick<SortProps, "trash" | "showKind">) {
  const { t } = useI18n();
  const fields: SortField[] = ["name", "size"];
  if (showKind) fields.push("kind");
  if (trash) fields.push("deleted_at");
  else fields.push("updated_at", "created_at");
  return fields.map((value) => ({ value, label: t(labels[value]) }));
}

export function SortSelector(props: SortProps) {
  const { t } = useI18n();
  const options = useOptions(props);
  return (
    <OptionMenu compact value={props.field} options={options}
      label={t(props.trash ? "toolbar.sortBy" : "toolbar.sortBasis")}
      onChange={(next) => { if (next !== props.field) props.onSort(next); }}
      className="min-w-[5.5rem] px-2 @min-[700px]:px-2.5" />
  );
}

const columnVisibility = (compact: SortField, field: SortField) =>
  compact === field ? "" : "hidden @min-[720px]:table-cell";

export function ListingHeaders(props: SortProps) {
  const { field, dir, trash, onSort, showKind } = props;
  const { t } = useI18n();
  const options = useOptions(props).filter((option) => option.value !== "name");
  const compact = field === "name" ? "size" : field;
  const time = trash ? "deleted_at" : field === "created_at" ? "created_at" : "updated_at";

  const header = (key: SortField, label: TranslationKey) => {
    const active = field === key;
    const Icon = active ? (dir === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
    const isTime = key === time;
    const canSwitch = compact === key || (!trash && isTime);
    return (
      <th aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"}
        className={`py-1.5 font-medium bg-zinc-900 border-b border-zinc-800 whitespace-nowrap ${
          key === "name" ? "w-full min-w-[70px] px-2 @min-[720px]:px-4" :
          `${columnVisibility(compact, key)} px-1 @min-[720px]:px-4`
        }`}>
        <span className="inline-flex items-center">
          <button type="button" onClick={() => onSort(key)}
            className={`inline-flex items-center gap-1 py-1.5 cursor-pointer hover:text-zinc-100 ${active ? "text-emerald-400" : ""}`}>
            {t(label)}
            <Icon aria-hidden="true" className="w-3 h-3 shrink-0" />
          </button>
          {canSwitch && (
            <span className={isTime && !trash ? "inline-flex" : "inline-flex @min-[720px]:hidden"}>
              <OptionMenu compact value={key} options={options} trigger="" label={t("pages.column")}
                onChange={onSort} />
            </span>
          )}
        </span>
      </th>
    );
  };
  return (
    <>
      {header("name", "list.colName")}
      {showKind && header("kind", "list.colType")}
      {header("size", "list.colSize")}
      {header(time, labels[time])}
      <th className="py-2 px-2 @min-[720px]:px-4 font-medium text-right bg-zinc-900 border-b border-zinc-800 whitespace-nowrap">
        {t("list.colActions")}
      </th>
    </>
  );
}

interface DetailProps {
  column: SortField;
  kind: string;
  size: number | null;
  date?: string | null;
  showKind: boolean;
}

// The narrow layout uses one switchable data column beside the name column.
export function ListingDetails({ column, kind, size, date, showKind }: DetailProps) {
  const compact = column === "name" ? "size" : column;
  const cell = "px-1 @min-[720px]:px-4 py-2.5 text-zinc-400 border-b border-zinc-800/60 whitespace-nowrap";
  const fullDate = date ? formatDate(date) : "—";
  const timeVisible = compact !== "kind" && compact !== "size";
  return (
    <>
      {showKind && <td className={`${cell} ${columnVisibility(compact, "kind")}`}>{kind}</td>}
      <td className={`${cell} font-mono ${columnVisibility(compact, "size")}`}>
        {size == null ? "—" : formatBytes(size)}
      </td>
      <td className={`${cell} ${timeVisible ? "" : "hidden @min-[720px]:table-cell"}`} title={fullDate}>
        <span className="hidden @min-[720px]:inline">{fullDate}</span>
        {timeVisible && (
          <span className="block @min-[720px]:hidden text-[11px] tabular-nums max-w-[100px] whitespace-normal">
            {fullDate}
          </span>
        )}
      </td>
    </>
  );
}
