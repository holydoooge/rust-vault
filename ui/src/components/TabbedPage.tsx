import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { TabStrip, type Tab } from "./TabStrip";
import { usePaneMotion } from "../hooks/useNavigationMotion";

interface Props<Id extends string> {
  label: string;
  tabs: readonly Tab<Id>[];
  active: Id;
  onSelect: (id: Id) => void;
  busy?: boolean;
  visible?: boolean;
  notices?: ReactNode;
  children: ReactNode;
}

export function TabbedPage<Id extends string>({ notices, children, visible = true, ...tabs }: Props<Id>) {
  const id = useId();
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [tabs.active]);
  usePaneMotion(body, visible ? tabs.active : null);

  return (
    <>
      <TabStrip page id={id} {...tabs} />
      {notices}
      <div id={`${id}-body`} ref={body} role="tabpanel" aria-labelledby={`${id}-${tabs.active}`}
        className="rv-page-body flex flex-col flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-contain p-3 @min-[700px]:p-5 gap-3">
        {children}
      </div>
    </>
  );
}
