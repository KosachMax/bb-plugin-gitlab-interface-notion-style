// GitLab Interface (Notion style) — the frontend bundle.
//
// A GitLab panel shaped like a Notion database. Issues and merge requests are
// two views of one table: Notion's view tabs, a toolbar with filter pills and
// search (both editing the one persisted query string), hairline-ruled rows
// with hover-only actions, and a COUNT footer. Opening a row shows a Notion
// page: breadcrumbs, a 40px title, a property block whose value cells are the
// editors, page comments, then the description. Merge requests add Pipeline,
// Discussions, and Changes as toggle sections, the diffs rendered by
// @pierre/diffs in the host's code theme. "Send agent" / "Review with agent"
// sit wherever an issue or merge request shows up, and every spawned thread
// comes back as a ⚡ tag.
//
// Sub-navigation lives in the nav panel's subPath, so deep links are
// #/issues/<host>/<namespace/path>/<iid> and
// #/merge_requests/<host>/<namespace/path>/<iid> — parsed from the right
// (last segment is the iid, first is the host, everything between is the
// project path) so subgroups of any depth work. A threadPanelAction opens
// the same merge-request page in a thread's right panel, auto-resolved to
// that thread's merge request.
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  definePluginApp,
  Markdown,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
  type PluginHomepageSectionProps,
  type PluginNavPanelProps,
  type ExperimentalThreadTabProps,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { toast } from "sonner";
import type { gitlabRpcContract } from "./server";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState } from "@/components/empty-state";
import {
  Avatar,
  Callout,
  ChipButton,
  DangerButton,
  DialogCallout,
  DialogCheck,
  DialogIcon,
  DIALOG_BODY,
  DIALOG_FOOTER,
  DIALOG_HEAD,
  DIALOG_LEAD,
  DIALOG_LIST,
  DIALOG_SHELL,
  DIALOG_TITLE,
  ViewerContext,
  colorForName,
  EmptyValue,
  FilterPill,
  Counter,
  ResetButton,
  SearchField,
  SecondaryButton,
  SegmentedControl,
  StatusIcon,
  UnderlineTab,
  UnderlineTabs,
  CARD,
  GhostButton,
  Icon,
  ICONS,
  Person,
  PrimaryButton,
  pillIcon,
  pillSurface,
  readinessSurface,
  PROPERTY_CONTROL_CLASS,
  PropertyRow,
  StatusPill,
  Tag,
  ToggleCaret,
  ViewTab,
  type NotionColor,
} from "@/components/notion";
import {
  matchesQuery,
  NoMatches,
  SearchableMenuContent,
} from "@/components/searchable-menu";
import { cn } from "@/lib/utils";
import { mergeAllowance } from "@/lib/merge";
import { dashboardReason } from "@/lib/dashboard";
import { barEntries, glyphFor, searchEmoji, withReaction } from "@/lib/reactions";
import {
  emojiFor,
  reviewVerdict,
  type Reaction,
} from "@/lib/review";
import {
  classifyJobStatus,
  formatDuration,
  isTerminalPipelineStatus,
  jobActions,
  mergeRequestIidFromRef,
  retryableJobs,
} from "@/lib/pipeline";
import { parsePatchFiles } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { workflowStage } from "@/lib/workflow";
import {
  MARKER,
  awaitsViewer,
  matchesItemQuery,
  parseItemQuery,
  queryProject,
  queryText,
  queryTokens,
  withoutQualifiers,
  withQualifier,
  withQueryText,
  type Kind,
} from "@/lib/item-query";

// ---------------------------------------------------------------------------
// Shapes, mirroring the rpc contract in server.ts. Declared here rather than
// inferred so the panel's own reads are checked against the contract.
// ---------------------------------------------------------------------------

interface ProjectInfo {
  /** Host-qualified ref, e.g. "gitlab.com/group/subgroup/app". */
  project: string;
  host: string;
  path: string;
  bbProjectId: string | null;
}

interface Item {
  project: string;
  iid: number;
  kind: Kind;
  title: string;
  /** GitLab-native: "opened" | "closed" | "merged" | "locked". */
  state: string;
  draft: boolean;
  author: string;
  labels: string[];
  assignees: string[];
  reviewers: string[];
  url: string;
  body: string;
  updatedAt: string;
}

interface Note {
  id: number;
  author: string;
  body: string;
  createdAt: string;
}

interface IssueDetail {
  project: string;
  iid: number;
  title: string;
  state: string;
  author: string;
  body: string;
  labels: string[];
  assignees: string[];
  url: string;
  updatedAt: string;
  notes: Note[];
}

interface Job {
  id: number;
  name: string;
  status: "success" | "failure" | "pending" | "neutral";
  /** GitLab's own word for it — "manual", "skipped", "canceled", … */
  rawStatus: string;
  url: string;
}

interface Discussion {
  id: string;
  /** A standalone comment rather than a thread. */
  individual: boolean;
  resolvable: boolean;
  /** Who resolved it; "" when unresolved or unknown. */
  resolvedBy: string;
  /** "" for a thread that is not attached to a file. */
  path: string;
  line: number | null;
  resolved: boolean;
  notes: Note[];
}

interface DiffFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  /** Raw unified diff, null when GitLab's copy is too big to inline. */
  patch: string | null;
}

interface MergeRequestDetail {
  project: string;
  iid: number;
  title: string;
  state: string;
  draft: boolean;
  author: string;
  body: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  sourceBranch: string;
  targetBranch: string;
  /** GitLab's own file count; the files load when the Changes tab opens. */
  changedFiles: number;
  /** The head commit a merge from this page is pinned to. */
  headSha: string;
  /** The merge request's own settings, to prefill the merge dialog. */
  squash: boolean;
  removeSourceBranch: boolean;
  /** A merge is already queued behind the running pipeline. */
  mergeScheduled: boolean;
  labels: string[];
  assignees: string[];
  reviewers: string[];
  mergeStatus: string;
  hasConflicts: boolean;
  approvalsRequired: number;
  approvalsLeft: number;
  approvedBy: string[];
  pipeline: { id: number; status: string; url: string } | null;
  jobs: Job[];
  discussions: Discussion[];
  reactions: Reaction[];
}

interface PipelineSummary {
  id: number;
  status: string;
  ref: string;
  sha: string;
  source: string;
  url: string;
  createdAt: string;
  updatedAt: string;
}

interface PipelineJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  allowFailure: boolean;
  url: string;
  durationSeconds: number | null;
}

interface PipelineDetail extends PipelineSummary {
  user: string;
  durationSeconds: number | null;
  yamlErrors: string | null;
}

interface ThreadLink {
  kind: Kind;
  project: string;
  iid: number;
  threadId: string;
  createdAt: string;
}

type LinksMap = Record<string, ThreadLink[]>;

interface Status {
  glabOk: boolean;
  glabError: string | null;
  hosts: string[];
  projects: ProjectInfo[];
  lastSyncedAt: string | null;
}

/** The key `listLinks` files a spawned thread under. */
function linkKey(kind: Kind, project: string, iid: number): string {
  return `${kind}:${project}!${iid}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Panel memory. bb unmounts the panel when you switch to a thread and back,
// which used to throw away the open page, the tab, filters, and scroll. The
// last route survives reloads (localStorage); the rest lives for the session.
// ---------------------------------------------------------------------------

const ROUTE_KEY = "gitlab-ui:route";
const stickyStore = new Map<string, unknown>();

function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // storage disabled — the panel just won't remember across reloads
  }
}

/**
 * Stale-while-revalidate for slow GitLab reads: a page shows what it last
 * loaded the instant it opens, while the fresh copy loads behind it.
 */
function cachedRead<T>(key: string): T | null {
  return (stickyStore.get(`swr:${key}`) as T | undefined) ?? null;
}

function cachedWrite<T>(key: string, value: T): void {
  stickyStore.set(`swr:${key}`, value);
}

/** State that outlives the component: same key, same value when it comes back. */
function useSticky<T>(
  key: string,
  initial: T,
): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() =>
    stickyStore.has(key) ? (stickyStore.get(key) as T) : initial,
  );
  const set = useCallback(
    (next: T | ((prev: T) => T)) =>
      setValue((prev) => {
        const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        stickyStore.set(key, resolved);
        return resolved;
      }),
    [key],
  );
  return [value, set];
}

function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, (Date.now() - then) / 1000);
  if (seconds < 3600) return `${Math.max(1, Math.floor(seconds / 60))}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

/** The trailing segment of a project ref — enough to identify it in a row. */
function shortProject(project: string): string {
  const parts = project.split("/");
  return parts[parts.length - 1] ?? project;
}

// ---------------------------------------------------------------------------
// Sub-routing — the navPanel owns /plugins/gitlab/gitlab/*, so sub-navigation
// lives in the route's subPath: "issues", "merge_requests", "new",
// "issues/<host>/<namespace/path>/<iid>". Deep-linkable, and browser
// back/forward walks panel history.
// ---------------------------------------------------------------------------

const PANEL_PATH = "gitlab-ui";

type Route =
  | { view: "issues" }
  | { view: "merge_requests" }
  | { view: "new" }
  | { view: "pipelines" }
  | { view: "branches" }
  | { view: "pipeline"; project: string; id: number }
  | { view: "issue"; project: string; iid: number }
  | { view: "merge_request"; project: string; iid: number };

/**
 * `[host, ...namespace, iid]` → a project ref plus its iid. Parsed from the
 * right because a GitLab namespace has any number of segments.
 */
function parseItemPath(
  parts: string[],
): { project: string; iid: number } | null {
  if (parts.length < 3) return null;
  const iid = Number(parts[parts.length - 1]);
  if (!Number.isInteger(iid) || iid <= 0) return null;
  return { project: parts.slice(0, -1).join("/"), iid };
}

function parseSubPath(subPath: string): Route {
  const parts = subPath.split("/").filter((part) => part.length > 0);
  if (parts[0] === "merge_requests") {
    const item = parseItemPath(parts.slice(1));
    return item === null
      ? { view: "merge_requests" }
      : { view: "merge_request", project: item.project, iid: item.iid };
  }
  if (parts[0] === "new") return { view: "new" };
  if (parts[0] === "branches") return { view: "branches" };
  if (parts[0] === "pipelines") {
    const item = parseItemPath(parts.slice(1));
    return item === null
      ? { view: "pipelines" }
      : { view: "pipeline", project: item.project, id: item.iid };
  }
  if (parts[0] === "issues") {
    const item = parseItemPath(parts.slice(1));
    return item === null
      ? { view: "issues" }
      : { view: "issue", project: item.project, iid: item.iid };
  }
  return { view: "issues" };
}

function routeToSubPath(route: Route): string {
  switch (route.view) {
    case "issues":
      return "issues";
    case "merge_requests":
      return "merge_requests";
    case "new":
      return "new";
    case "pipelines":
      return "pipelines";
    case "branches":
      return "branches";
    case "pipeline":
      return `pipelines/${route.project}/${route.id}`;
    case "issue":
      return `issues/${route.project}/${route.iid}`;
    case "merge_request":
      return `merge_requests/${route.project}/${route.iid}`;
  }
}

function useSubPathRoute(subPath: string): [Route, (route: Route) => void] {
  const bbNavigate = useBbNavigate();
  const route = useMemo(() => parseSubPath(subPath), [subPath]);
  const navigate = useCallback(
    (next: Route) => {
      bbNavigate.toPluginPanel(PANEL_PATH, { subPath: routeToSubPath(next) });
    },
    [bbNavigate],
  );
  return [route, navigate];
}

// ---------------------------------------------------------------------------
// Data hooks.
// ---------------------------------------------------------------------------

interface ItemQuery {
  kind: Kind;
  /** null = every tracked project. */
  project?: string | null;
  state?: "open" | "closed";
}

/**
 * Cached items for one kind. The list view filters what comes back with the
 * panel's own query grammar; the coarse `project`/`state` arguments exist for
 * the surfaces that only ever want one slice (homepage, merge-request picker).
 */
function useItems({ kind, project = null, state }: ItemQuery): {
  items: Item[] | null;
  error: string | null;
  reload: () => void;
} {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [result, setResult] = useState<{
    items: Item[] | null;
    error: string | null;
  }>({ items: null, error: null });
  const reload = useCallback(() => {
    rpc
      .call("listItems", {
        kind,
        ...(project === null ? {} : { project }),
        ...(state === undefined ? {} : { state }),
      })
      .then(
        (value) => setResult({ items: value.items, error: null }),
        (error: unknown) =>
          setResult({ items: null, error: errorText(error) }),
      );
  }, [rpc, kind, project, state]);
  useEffect(() => {
    reload();
  }, [reload]);
  useRealtime("data-changed", reload);
  return { ...result, reload };
}

function useStatus(): Status | null {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [status, setStatus] = useState<Status | null>(null);
  const reload = useCallback(() => {
    rpc.call("status").then(
      (value) => setStatus(value),
      () => {},
    );
  }, [rpc]);
  useEffect(() => {
    reload();
  }, [reload]);
  useRealtime("data-changed", reload);
  return status;
}

function useLinks(): LinksMap {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [links, setLinks] = useState<LinksMap>({});
  const reload = useCallback(() => {
    rpc.call("listLinks").then(
      (value) => setLinks(value.links),
      () => {},
    );
  }, [rpc]);
  useEffect(() => {
    reload();
  }, [reload]);
  useRealtime("links-changed", reload);
  return links;
}

function useSpawn(): {
  spawn: (kind: Kind, project: string, iid: number) => void;
  spawningKey: string | null;
} {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const navigate = useBbNavigate();
  const [spawningKey, setSpawningKey] = useState<string | null>(null);
  const spawn = useCallback(
    (kind: Kind, project: string, iid: number) => {
      setSpawningKey(linkKey(kind, project, iid));
      rpc
        .call(kind === "mr" ? "startReview" : "startWork", { project, iid })
        .then((result) => navigate.toThread(result.threadId))
        .catch((error: unknown) => toast.error(errorText(error)))
        .finally(() => setSpawningKey(null));
    },
    [rpc, navigate],
  );
  return { spawn, spawningKey };
}

/** Plugin settings the panel reads, cached at module level — one fetch per load. */
interface UiSettings {
  promotionBranch: string;
  assigneesReview: boolean;
  reactionApprovals: boolean;
  allowMerge: boolean;
  homeLayout: string;
  homeGroups: string[];
  homeRows: number;
  homeHideEmpty: boolean;
  homeCollapsed: string[];
  homeComposerAtBottom: boolean;
}
let uiSettings: UiSettings = {
  promotionBranch: "",
  assigneesReview: false,
  reactionApprovals: false,
  allowMerge: true,
  homeLayout: "counters",
  homeGroups: ["action", "ready", "review", "waiting"],
  homeRows: 8,
  homeHideEmpty: false,
  homeCollapsed: ["waiting"],
  homeComposerAtBottom: false,
};
let uiSettingsLoaded = false;

function useUiSettings(): UiSettings {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [value, setValue] = useState<UiSettings>(uiSettings);
  const fetchSettings = useCallback(() => {
    rpc.call("uiSettings").then(
      (result) => {
        uiSettings = result;
        uiSettingsLoaded = true;
        setValue(result);
      },
      () => {},
    );
  }, [rpc]);
  useEffect(() => {
    if (uiSettingsLoaded) {
      setValue(uiSettings);
      return;
    }
    fetchSettings();
  }, [fetchSettings]);
  useRealtime("settings-changed", fetchSettings);
  return value;
}

/** The glab viewer's username, cached at module level — one fetch per load. */
let viewerUsername: string | null = null;

function useViewer(): string | null {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [username, setUsername] = useState<string | null>(viewerUsername);
  useEffect(() => {
    if (viewerUsername !== null) return;
    rpc.call("viewer").then(
      (result) => {
        viewerUsername = result.username;
        setUsername(result.username);
      },
      () => {},
    );
  }, [rpc]);
  return username;
}

function useItemMutations() {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const setIssueState = useCallback(
    (project: string, iid: number, state: "open" | "closed") =>
      rpc
        .call("setIssueState", { project, iid, state })
        .then(() =>
          toast.success(
            state === "closed" ? `#${iid} closed` : `#${iid} reopened`,
          ),
        ),
    [rpc],
  );
  const setAssignees = useCallback(
    (project: string, iid: number, assignees: string[], kind: Kind = "issue") =>
      rpc.call("setAssignees", { project, iid, assignees, kind }),
    [rpc],
  );
  const setReviewers = useCallback(
    (project: string, iid: number, reviewers: string[]) =>
      rpc.call("setReviewers", { project, iid, reviewers }),
    [rpc],
  );
  const setLabels = useCallback(
    (project: string, iid: number, labels: string[], kind: Kind = "issue") =>
      rpc.call("setLabels", { project, iid, labels, kind }),
    [rpc],
  );
  return { setIssueState, setAssignees, setReviewers, setLabels };
}

// ---------------------------------------------------------------------------
// Shared bits, in Notion's vocabulary (see components/notion.tsx).
// ---------------------------------------------------------------------------

/** GitLab state → a Notion status color. Open is blue (in progress), not quiet. */
function stateColor(state: string, draft = false): NotionColor {
  if (state === "opened") return draft ? "default" : "blue";
  if (state === "merged") return "purple";
  if (state === "locked") return "gray";
  return "red";
}

function stateLabel(state: string, draft = false): string {
  if (state === "opened") return draft ? "Draft" : "Open";
  return state.charAt(0).toUpperCase() + state.slice(1);
}

function StateStatus({ state, draft }: { state: string; draft?: boolean }) {
  return (
    <StatusPill color={stateColor(state, draft)}>
      {stateLabel(state, draft)}
    </StatusPill>
  );
}

/** A GitLab pipeline or job status → a Notion status color. */
function pipelineColor(status: string): NotionColor {
  switch (status) {
    case "success":
      return "green";
    case "failed":
      return "red";
    case "running":
      return "blue";
    case "pending":
    case "created":
    case "preparing":
    case "scheduled":
    case "waiting_for_resource":
      return "yellow";
    case "manual":
      return "purple";
    default:
      // canceled, skipped, and whatever GitLab adds later
      return "gray";
  }
}

function PipelineStatus({ status }: { status: string }) {
  const label = status.length > 0 ? status.replace(/_/g, " ") : "unknown";
  return (
    <StatusPill color={pipelineColor(status)} pulse={status === "running"}>
      {label.charAt(0).toUpperCase() + label.slice(1)}
    </StatusPill>
  );
}

// GitLab's own label colors, shared by every surface. They load with the
// per-project directory; until then a label falls back to a stable hue.
const labelColorStore = {
  colors: {} as Record<string, string>,
  version: 0,
  listeners: new Set<() => void>(),
};

function mergeLabelColors(colors: Record<string, string>) {
  let changed = false;
  for (const [name, hex] of Object.entries(colors)) {
    if (labelColorStore.colors[name] !== hex) {
      labelColorStore.colors[name] = hex;
      changed = true;
    }
  }
  if (!changed) return;
  labelColorStore.version += 1;
  for (const listener of labelColorStore.listeners) listener();
}

function useLabelColors(): Record<string, string> {
  useSyncExternalStore(
    (listener) => {
      labelColorStore.listeners.add(listener);
      return () => labelColorStore.listeners.delete(listener);
    },
    () => labelColorStore.version,
  );
  return labelColorStore.colors;
}

/**
 * A label is a quiet gray tag with a dot in the label's own GitLab color:
 * recognizable, and a row of labels no longer reads as a rainbow.
 */
function LabelTag({ label }: { label: string }) {
  const colors = useLabelColors();
  return (
    <Tag dot={colors[label] ?? colorForName(label)} title={label}>
      {label}
    </Tag>
  );
}

/** Multi-select labels. */
function LabelTags({ labels, max }: { labels: string[]; max?: number }) {
  if (labels.length === 0) return null;
  const shown = max === undefined ? labels : labels.slice(0, max);
  return (
    <>
      {shown.map((label) => (
        <LabelTag key={label} label={label} />
      ))}
      {max !== undefined && labels.length > max ? (
        <span className="shrink-0 text-xs text-muted-foreground">
          +{labels.length - max}
        </span>
      ) : null}
    </>
  );
}

function ThreadPills({ links }: { links: ThreadLink[] | undefined }) {
  const navigate = useBbNavigate();
  if (links === undefined || links.length === 0) return null;
  return (
    <>
      {links.map((link, index) => (
        <button
          key={link.threadId}
          type="button"
          title={`Open BB thread ${link.threadId}`}
          onClick={(event) => {
            event.stopPropagation();
            navigate.toThread(link.threadId);
          }}
          className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded bg-yellow-500/30 px-1.5 text-sm leading-5 text-yellow-950 transition-opacity hover:opacity-80 [.dark_&]:bg-yellow-400/45 [.dark_&]:text-yellow-50"
        >
          ⚡ agent{links.length > 1 ? ` ${index + 1}` : ""}
        </button>
      ))}
    </>
  );
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function PageSkeleton() {
  return (
    <div className="flex flex-col gap-3 pt-14">
      <Skeleton className="h-10 w-3/4" />
      <div className="flex flex-col gap-2 pt-4">
        {[0, 1, 2, 3].map((row) => (
          <div key={row} className="flex gap-3">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-5 w-48" />
          </div>
        ))}
      </div>
      <Skeleton className="mt-6 h-32 w-full" />
    </div>
  );
}

/** A Notion page comment: avatar, name, time, body (long ones fold). */
function CommentItem({ note }: { note: Note }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const element = bodyRef.current;
    if (element !== null) setOverflows(element.scrollHeight > element.clientHeight + 4);
  }, [note.body]);
  return (
    <div className="flex items-start gap-2 py-1.5">
      <Avatar username={note.author} size={24} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-2 text-sm">
          <span className="font-medium text-foreground">{note.author}</span>
          <span
            className="text-xs text-muted-foreground"
            title={formatDateTime(note.createdAt)}
          >
            {relativeTime(note.createdAt)}
          </span>
        </p>
        <div
          ref={bodyRef}
          className={cn(
            !expanded && "max-h-[7.5rem] overflow-hidden",
            !expanded && overflows && "[mask-image:linear-gradient(to_bottom,black_80%,transparent)]",
          )}
        >
          <Markdown content={note.body} className="text-sm leading-relaxed" />
        </div>
        {overflows || expanded ? (
          <button
            type="button"
            className="mt-0.5 rounded px-1 text-sm text-muted-foreground transition-colors -ml-1 hover:bg-state-hover hover:text-foreground"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? "Show less" : "Show more"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** Comments past this many fold behind "N more comments", newest kept. */
const VISIBLE_COMMENTS = 3;

/**
 * Page comments, where Notion keeps them: between the properties and the
 * body. A one-line "Add a comment…" that grows; ⌘/Ctrl+Enter posts.
 */
function PageComments({
  method,
  project,
  iid,
  notes,
  onPosted,
}: {
  method: "commentIssue" | "commentMergeRequest";
  project: string;
  iid: number;
  notes: Note[];
  onPosted: () => void;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const viewer = useViewer();
  const [body, setBody] = useState("");
  const [posting, setPosting] = useState(false);
  const post = useCallback(() => {
    if (body.trim().length === 0 || posting) return;
    setPosting(true);
    rpc
      .call(method, { project, iid, body })
      .then(() => {
        setBody("");
        onPosted();
      })
      .catch((error: unknown) => toast.error(errorText(error)))
      .finally(() => setPosting(false));
  }, [rpc, method, project, iid, body, posting, onPosted]);
  const ready = body.trim().length > 0;
  const [showAll, setShowAll] = useState(false);
  const hidden = showAll ? 0 : Math.max(0, notes.length - VISIBLE_COMMENTS);
  return (
    <div className="flex flex-col gap-1">
      {hidden > 0 ? (
        <button
          type="button"
          className="flex h-7 items-center gap-1.5 self-start rounded-md px-1 text-sm text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          onClick={() => setShowAll(true)}
        >
          <Icon path={ICONS.comment} size={14} />
          {hidden} more comment{hidden === 1 ? "" : "s"}
        </button>
      ) : null}
      {notes.length > 0 ? (
        <div className="flex flex-col">
          {notes.slice(hidden).map((note, index) => (
            <CommentItem key={`${note.createdAt}-${hidden + index}`} note={note} />
          ))}
        </div>
      ) : null}
      <div className="flex items-start gap-2 py-1.5">
        <Avatar username={viewer ?? "me"} size={24} className="mt-0.5" />
        <Textarea
          value={body}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              post();
            }
          }}
          placeholder="Add a comment…"
          aria-label="New comment"
          rows={ready ? 3 : 1}
          className="min-h-6 flex-1 resize-none border-none bg-transparent px-0 py-0.5 text-sm leading-5 shadow-none placeholder:text-muted-foreground/60 focus-visible:ring-0"
        />
        {ready ? (
          <PrimaryButton
            className="h-6 px-2 text-xs"
            disabled={posting}
            onClick={post}
            title="Post comment (⌘/Ctrl+Enter)"
          >
            {posting ? "Posting…" : "Comment"}
          </PrimaryButton>
        ) : null}
      </div>
    </div>
  );
}

/** Notion's top bar on a page: breadcrumbs left, page actions right. */
function PageTopBar({
  crumbs,
  actions,
}: {
  crumbs: Array<{ label: string; title?: string; onClick?: () => void }>;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-9 items-center gap-0.5 text-sm">
      {crumbs.map((crumb, index) => (
        <span key={index} className="flex min-w-0 items-center gap-0.5">
          {index > 0 ? (
            <span className="px-0.5 text-muted-foreground/50">/</span>
          ) : null}
          {crumb.onClick !== undefined ? (
            <button
              type="button"
              onClick={crumb.onClick}
              title={crumb.title}
              className="min-w-0 cursor-pointer truncate rounded-md border-0 bg-transparent px-1.5 py-0.5 text-foreground/80 transition-colors hover:bg-state-hover hover:text-foreground"
            >
              {crumb.label}
            </button>
          ) : (
            <span
              title={crumb.title}
              className="min-w-0 truncate px-1.5 py-0.5 text-foreground"
            >
              {crumb.label}
            </span>
          )}
        </span>
      ))}
      <span className="flex-1" />
      {actions}
    </div>
  );
}

/** "⋯" page menu: open on GitLab, copy link. */
function PageMoreMenu({ url }: { url: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <GhostButton aria-label="More page actions" className="w-7 justify-center px-0">
          <Icon path={ICONS.more} />
        </GhostButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => window.open(url, "_blank")}>
          Open in GitLab ↗
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            navigator.clipboard.writeText(url).then(
              () => toast.success("Link copied"),
              () => toast.error("Could not copy the link"),
            );
          }}
        >
          Copy link
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The page's body text, at Notion's 16px reading size. */
function PageBody16({ body }: { body: string }) {
  return body.length > 0 ? (
    <Markdown
      content={body}
      className="text-base leading-normal [&_h1]:mt-8 [&_h1]:text-[1.875em] [&_h1]:font-semibold [&_h2]:mt-6 [&_h2]:text-[1.5em] [&_h2]:font-semibold [&_h3]:mt-4 [&_h3]:text-[1.25em] [&_h3]:font-semibold [&_h4]:text-[1em] [&_h4]:font-semibold"
    />
  ) : (
    <p className="text-base text-muted-foreground/50">No description.</p>
  );
}

// ---------------------------------------------------------------------------
// The database view: view tabs, a toolbar (filter, search, New), filter
// pills, and a Notion table. Pills and search both edit the one query string
// through lib/item-query, so the filter persists exactly as it always has.
// ---------------------------------------------------------------------------

type FilterKey =
  | "is"
  | "draft"
  | "assignee"
  | "reviewer"
  | "author"
  | "label"
  | "project";

interface FilterOption {
  /** The qualifier this option writes, e.g. `["is", "open"]`. */
  key: string;
  value: string;
  label: string;
  /** How the option draws in the menu; defaults to its label. */
  content?: React.ReactNode;
}

const FILTER_TITLES: Record<FilterKey, string> = {
  is: "Status",
  draft: "Draft",
  assignee: "Assignee",
  reviewer: "Reviewer",
  author: "Author",
  label: "Label",
  project: "Project",
};

const FILTER_ICONS: Record<FilterKey, string> = {
  is: ICONS.status,
  draft: ICONS.page,
  assignee: ICONS.user,
  reviewer: ICONS.users,
  author: ICONS.user,
  label: ICONS.list,
  project: ICONS.folder,
};

/** Which query tokens belong to a pill. `no:` rides with its property. */
function tokenBelongsTo(filter: FilterKey, key: string, value: string): boolean {
  const word = value.toLowerCase();
  switch (filter) {
    case "is":
      return key === "is" && word !== "draft";
    case "draft":
      return key === "is" && word === "draft";
    case "assignee":
      return key === "assignee" || (key === "no" && word === "assignee");
    case "reviewer":
      return key === "reviewer" || (key === "no" && word === "reviewer");
    case "label":
      return key === "label" || (key === "no" && word === "label");
    default:
      return key === filter;
  }
}

/** The state words a pill offers, in GitLab's own order. */
const STATE_OPTIONS: Record<Kind, Array<{ value: string; state: string }>> = {
  issue: [
    { value: "open", state: "opened" },
    { value: "closed", state: "closed" },
  ],
  mr: [
    { value: "open", state: "opened" },
    { value: "merged", state: "merged" },
    { value: "closed", state: "closed" },
    { value: "locked", state: "locked" },
  ],
};

/** Per-project people and labels from GitLab, fetched once and shared. */
const directoryCache = new Map<
  string,
  Promise<{ people: string[]; labels: string[] }>
>();

/**
 * Everyone and every label the given projects know, not just the ones on the
 * loaded rows: a filter that offers five names because five people appear in
 * the cache is useless on an instance with hundreds of members. Label colors
 * go to the shared store as a side effect.
 */
function useDirectory(
  projectRefs: string[],
  options: { people?: boolean } = {},
): { people: string[]; labels: string[] } {
  const wantPeople = options.people ?? true;
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [directory, setDirectory] = useState<{ people: string[]; labels: string[] }>({
    people: [],
    labels: [],
  });
  const key = `${wantPeople ? "p" : "-"}:${projectRefs.join("|")}`;
  useEffect(() => {
    let cancelled = false;
    Promise.all(
      projectRefs.map((project) => {
        // A directory that included people also satisfies one that did not.
        const cacheKey = `${wantPeople ? "p" : "-"}:${project}`;
        let pending = directoryCache.get(`p:${project}`) ?? directoryCache.get(cacheKey);
        if (pending === undefined) {
          // Labels give every tag its GitLab color, so pages always want
          // them; the member list is only for filters and pickers.
          pending = Promise.all([
            wantPeople
              ? rpc.call("assignableUsers", { project })
              : Promise.resolve({ users: [] as string[] }),
            rpc.call("projectLabels", { project }),
          ]).then(([users, projectLabels]) => {
            mergeLabelColors(projectLabels.colors);
            return { people: users.users, labels: projectLabels.labels };
          });
          // A failed fetch must not be cached as an empty answer forever.
          pending.catch(() => directoryCache.delete(cacheKey));
          directoryCache.set(cacheKey, pending);
        }
        return pending.catch(() => ({ people: [] as string[], labels: [] as string[] }));
      }),
    ).then((all) => {
      if (cancelled) return;
      setDirectory({
        people: [...new Set(all.flatMap((entry) => entry.people))],
        labels: [...new Set(all.flatMap((entry) => entry.labels))],
      });
    });
    return () => {
      cancelled = true;
    };
    // `key` stands for the list's identity.
  }, [rpc, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return directory;
}

function useFilterOptions(
  kind: Kind,
  items: Item[] | null,
  projects: ProjectInfo[],
): Record<FilterKey, FilterOption[]> {
  const viewer = useViewer();
  const directory = useDirectory(projects.map((entry) => entry.project));
  return useMemo(() => {
    const users = new Set<string>(directory.people);
    const labels = new Set<string>(directory.labels);
    for (const item of items ?? []) {
      if (item.author.length > 0) users.add(item.author);
      for (const username of item.assignees) users.add(username);
      for (const username of item.reviewers) users.add(username);
      for (const label of item.labels) labels.add(label);
    }
    const people = [...users]
      .filter((username) => username !== viewer)
      .sort((a, b) => a.localeCompare(b));
    const me: FilterOption[] =
      viewer === null
        ? []
        : [
            {
              key: "",
              value: "@me",
              label: "Me",
              content: <Person username={`${viewer} (me)`} />,
            },
          ];
    const asPeople = (key: string): FilterOption[] => [
      ...me.map((option) => ({ ...option, key })),
      ...people.map((username) => ({
        key,
        value: username,
        label: username,
        content: <Person username={username} />,
      })),
    ];
    return {
      is: STATE_OPTIONS[kind].map((option) => ({
        key: "is",
        value: option.value,
        label: stateLabel(option.state),
        content: <StateStatus state={option.state} />,
      })),
      draft: [{ key: "is", value: "draft", label: "Draft only" }],
      assignee: [
        { key: "no", value: "assignee", label: "No assignee" },
        ...asPeople("assignee"),
      ],
      reviewer: [
        { key: "no", value: "reviewer", label: "No reviewer" },
        ...asPeople("reviewer"),
      ],
      author: asPeople("author"),
      label: [
        { key: "no", value: "label", label: "No label" },
        ...[...labels]
          .sort((a, b) => a.localeCompare(b))
          .map((label) => ({
            key: "label",
            value: label,
            label,
            content: <LabelTag label={label} />,
          })),
      ],
      project: projects.map((entry) => ({
        key: "project",
        value: entry.project,
        label: shortProject(entry.project),
      })),
    };
  }, [kind, items, projects, viewer, directory]);
}

function FilterPillMenu({
  filter,
  query,
  onQuery,
  options,
  defaultOpen,
  onClosed,
}: {
  filter: FilterKey;
  query: string;
  onQuery: (query: string) => void;
  options: FilterOption[];
  defaultOpen: boolean;
  onClosed: () => void;
}) {
  const tokens = queryTokens(query).filter((token) =>
    tokenBelongsTo(filter, token.key, token.value),
  );
  const selected = new Set(
    tokens.map((token) => `${token.key}:${token.value.toLowerCase()}`),
  );
  const isSelected = (option: FilterOption) =>
    selected.has(`${option.key}:${option.value.toLowerCase()}`);
  const chosen = options.filter(isSelected);
  // A value typed by hand that no option lists (an old username, say).
  const extra = tokens.filter(
    (token) =>
      !options.some(
        (option) =>
          option.key === token.key &&
          option.value.toLowerCase() === token.value.toLowerCase(),
      ),
  );
  const summary = [
    ...chosen.map((option) => option.label),
    ...extra.map((token) => token.value),
  ];
  const toggle = (option: FilterOption, on: boolean) => {
    onQuery(
      on
        ? withQualifier(query, option.key, option.value)
        : withoutQualifiers(
            query,
            (key, value) =>
              key === option.key &&
              value.toLowerCase() === option.value.toLowerCase(),
          ),
    );
  };
  const title = FILTER_TITLES[filter];
  return (
    <DropdownMenu
      defaultOpen={defaultOpen}
      onOpenChange={(open) => {
        if (!open) onClosed();
      }}
    >
      <DropdownMenuTrigger asChild>
        <FilterPill
          active={summary.length > 0}
          icon={FILTER_ICONS[filter]}
          removeLabel={`Remove the ${title.toLowerCase()} filter`}
          onRemove={() =>
            onQuery(withoutQualifiers(query, (key, value) => tokenBelongsTo(filter, key, value)))
          }
        >
          {filter === "draft"
            ? "Draft only"
            : summary.length > 0
              ? `${title}: ${summary.join(", ")}`
              : title}
        </FilterPill>
      </DropdownMenuTrigger>
      <SearchableMenuContent
        title={title}
        placeholder={`Search ${title.toLowerCase()}…`}
        className={options.length > 8 ? "w-72" : undefined}
      >
        {(needle) => {
          // The chosen ones stay on top; the rest keep their order.
          const visible = options
            .filter((option) => matchesQuery(needle, option.label, option.value))
            .sort((a, b) => Number(isSelected(b)) - Number(isSelected(a)));
          return (
            <>
              {visible.length === 0 ? <NoMatches query={needle} /> : null}
              {visible.map((option) => (
                <DropdownMenuCheckboxItem
                  key={`${option.key}:${option.value}`}
                  checked={isSelected(option)}
                  onCheckedChange={(checked) => toggle(option, checked === true)}
                  onSelect={(event) => event.preventDefault()}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {option.content ?? (
                      <span className="truncate">{option.label}</span>
                    )}
                  </span>
                </DropdownMenuCheckboxItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-muted-foreground"
                onSelect={() =>
                  onQuery(
                    withoutQualifiers(query, (key, value) =>
                      tokenBelongsTo(filter, key, value),
                    ),
                  )
                }
              >
                Delete filter
              </DropdownMenuItem>
            </>
          );
        }}
      </SearchableMenuContent>
    </DropdownMenu>
  );
}

function FilterBar({
  kind,
  items,
  projects,
  query,
  onQuery,
}: {
  kind: Kind;
  items: Item[] | null;
  projects: ProjectInfo[];
  query: string;
  onQuery: (query: string) => void;
}) {
  const options = useFilterOptions(kind, items, projects);
  // A pill added from "+ Filter" shows (and opens) before it has a value.
  const [pending, setPending] = useState<FilterKey | null>(null);
  const available: FilterKey[] = [
    "is",
    ...(kind === "mr" ? (["draft"] as const) : []),
    "assignee",
    ...(kind === "mr" ? (["reviewer"] as const) : []),
    "author",
    "label",
    ...(projects.length > 1 ? (["project"] as const) : []),
  ];
  const tokens = queryTokens(query);
  const shown = available.filter(
    (filter) =>
      filter === pending ||
      tokens.some((token) => tokenBelongsTo(filter, token.key, token.value)),
  );
  const addable = available.filter((filter) => !shown.includes(filter));
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {shown.map((filter) =>
        filter === "draft" ? (
          <FilterPill
            key={filter}
            active
            icon={FILTER_ICONS.draft}
            removeLabel="Remove the draft filter"
            onRemove={() =>
              onQuery(withoutQualifiers(query, (key, value) => tokenBelongsTo("draft", key, value)))
            }
            onClick={() =>
              onQuery(withoutQualifiers(query, (key, value) => tokenBelongsTo("draft", key, value)))
            }
            title="Remove the draft filter"
          >
            Draft only
          </FilterPill>
        ) : (
          <FilterPillMenu
            key={filter}
            filter={filter}
            query={query}
            onQuery={onQuery}
            options={options[filter]}
            defaultOpen={filter === pending}
            onClosed={() => setPending(null)}
          />
        ),
      )}
      {addable.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <GhostButton className="px-2">
              <Icon path={ICONS.plus} size={15} />
              Filter
            </GhostButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-48">
            {addable.map((filter) => (
              <DropdownMenuItem
                key={filter}
                onSelect={() => {
                  if (filter === "draft") {
                    onQuery(withQualifier(query, "is", "draft"));
                  } else {
                    setPending(filter);
                  }
                }}
              >
                <Icon path={FILTER_ICONS[filter]} className="text-muted-foreground" />
                {filter === "draft" ? "Draft only" : FILTER_TITLES[filter]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {shown.length > 0 ? (
        <ResetButton
          onClick={() => {
            setPending(null);
            // Back to the default view (open items), keeping the search text.
            onQuery(withQueryText(DEFAULT_QUERY, queryText(query)));
          }}
        />
      ) : null}
    </div>
  );
}

/** The list search: the free text of the query, always visible. */
function SearchBox({
  query,
  onQuery,
  placeholder,
}: {
  query: string;
  onQuery: (query: string) => void;
  placeholder: string;
}) {
  // The query keeps tokens only, so typed spaces live here until the next word.
  const [draft, setDraft] = useState<string | null>(null);
  const text = queryText(query);
  return (
    <span
      className="contents"
      onBlur={() => setDraft(null)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          setDraft(null);
          onQuery(withQueryText(query, ""));
        }
      }}
    >
      <SearchField
        value={draft ?? text}
        onChange={(value) => {
          setDraft(value);
          onQuery(withQueryText(query, value));
        }}
        placeholder={placeholder}
        label="Search"
      />
    </span>
  );
}

/** Network failures ("no such host", "dial tcp") mean VPN or Wi-Fi, not a bug. */
const UNREACHABLE = /no such host|dial tcp|i\/o timeout|connection refused|network is unreachable|could not resolve|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i;

/** The host named in a glab error, from its --hostname flag or the API URL. */
function errorHost(message: string): string | null {
  return /--hostname\s+(\S+)/.exec(message)?.[1] ?? /https?:\/\/([^/\s"]+)/.exec(message)?.[1] ?? null;
}

/**
 * An error as a person reads it: the cause on top, a Retry, and the raw glab
 * output folded under Details instead of a full API URL across the page.
 */
function ErrorCallout({ error, onRetry, className }: { error: string; onRetry?: () => void; className?: string }) {
  const unreachable = UNREACHABLE.test(error);
  const host = errorHost(error);
  return (
    <Callout
      icon="⚠️"
      tone="warn"
      {...(className !== undefined ? { className } : {})}
      {...(unreachable ? { details: error } : {})}
      {...(onRetry !== undefined ? { action: <SecondaryButton onClick={onRetry}>Retry</SecondaryButton> } : {})}
    >
      {unreachable ? (
        <>
          <div className="font-semibold text-foreground">Can&apos;t reach {host ?? "GitLab"}</div>
          <div className="text-muted-foreground">Check the VPN or network connection.</div>
        </>
      ) : (
        <span className="break-words">{error}</span>
      )}
    </Callout>
  );
}

// ---------------------------------------------------------------------------
// The table. Fixed column widths with hairline cell rules, a title column
// that grows, hover-only row actions, and a COUNT footer under the title.
// Narrow panels scroll the table sideways, as Notion does.
// ---------------------------------------------------------------------------

const CELL = "h-9 border-r border-border/70 px-2 align-middle last:border-r-0";
/** The title column stays put while the rest of a wide table scrolls. */
const STICKY_CELL =
  "sticky left-0 z-[1] bg-background group-hover:bg-[color-mix(in_srgb,var(--background),var(--foreground)_4%)] group-focus-visible:bg-[color-mix(in_srgb,var(--background),var(--foreground)_4%)]";
/** Open MR waiting on you: a blue bar on the name cell, same hue as the Open pill. */
const AWAITING_BAR =
  "before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:z-[2] before:w-[3px] before:bg-blue-600 [.dark_&]:before:bg-blue-400";

function HeaderCell({
  icon,
  children,
  className,
  resize,
}: {
  icon: string;
  children: React.ReactNode;
  className?: string;
  /** Makes the column's right edge draggable; double-click restores the default. */
  resize?: { width: number; onWidth: (width: number) => void; onReset: () => void };
}) {
  return (
    <th
      scope="col"
      className={cn(
        "group/th h-9 px-2 text-left align-middle text-sm font-normal text-muted-foreground",
        resize !== undefined && "relative",
        className,
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <Icon path={icon} />
        <span className="truncate">{children}</span>
      </span>
      {resize !== undefined ? (
        <span
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize column"
          title="Drag to resize · double-click to reset"
          className="absolute -right-1 top-0 z-[2] flex h-full w-2 cursor-col-resize touch-none justify-center"
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const handle = event.currentTarget;
            // A second press within 350 ms is a double-click: reset, don't drag.
            const last = Number(handle.dataset.lastDown ?? 0);
            handle.dataset.lastDown = String(event.timeStamp);
            if (event.timeStamp - last < 350) {
              resize.onReset();
              return;
            }
            handle.setPointerCapture(event.pointerId);
            const startX = event.clientX;
            const startWidth = resize.width;
            const move = (next: PointerEvent) => resize.onWidth(startWidth + next.clientX - startX);
            const up = () => {
              handle.removeEventListener("pointermove", move);
              handle.removeEventListener("pointerup", up);
              handle.removeEventListener("pointercancel", up);
              document.body.style.cursor = "";
            };
            document.body.style.cursor = "col-resize";
            handle.addEventListener("pointermove", move);
            handle.addEventListener("pointerup", up);
            handle.addEventListener("pointercancel", up);
          }}
        >
          <span className="h-full w-0.5 rounded-full bg-[rgb(35,131,226)] opacity-0 transition-opacity group-hover/th:opacity-40 hover:!opacity-100" />
        </span>
      ) : null}
    </th>
  );
}

type ColumnKey = "name" | "author" | "status" | "reviewer" | "assignee" | "labels" | "project" | "updated" | "id";

const DEFAULT_COLUMN_WIDTHS: Record<ColumnKey, number> = {
  name: 340,
  author: 170,
  status: 112,
  reviewer: 170,
  assignee: 170,
  labels: 200,
  project: 150,
  updated: 96,
  id: 76,
};

/** Column widths the person dragged, remembered per table. */
function useColumnWidths(table: string) {
  const key = `gitlab-ui:column-widths:${table}`;
  const [widths, setWidths] = useState<Record<ColumnKey, number>>(() => {
    try {
      return { ...DEFAULT_COLUMN_WIDTHS, ...(JSON.parse(readStored(key) ?? "{}") as Partial<Record<ColumnKey, number>>) };
    } catch {
      return DEFAULT_COLUMN_WIDTHS;
    }
  });
  const save = (next: Record<ColumnKey, number>) => {
    setWidths(next);
    writeStored(key, JSON.stringify(next));
  };
  const resize = (column: ColumnKey) => ({
    width: widths[column],
    onWidth: (width: number) =>
      setWidths((prev) => {
        const next = { ...prev, [column]: Math.round(Math.min(900, Math.max(column === "name" ? 160 : 60, width))) };
        writeStored(key, JSON.stringify(next));
        return next;
      }),
    onReset: () => save({ ...widths, [column]: DEFAULT_COLUMN_WIDTHS[column] }),
  });
  return { widths, resize };
}

function RowMenu({ item }: { item: Item }) {
  const viewer = useViewer();
  const { setIssueState, setAssignees } = useItemMutations();
  const assignedToMe = viewer !== null && item.assignees.includes(viewer);
  const ref = `${MARKER[item.kind]}${item.iid}`;

  const toggleSelfAssign = () => {
    if (viewer === null) return;
    const next = assignedToMe
      ? item.assignees.filter((username) => username !== viewer)
      : [...item.assignees, viewer];
    setAssignees(item.project, item.iid, next)
      .then(() =>
        toast.success(
          assignedToMe ? `Unassigned from ${ref}` : `Assigned to ${ref}`,
        ),
      )
      .catch((error: unknown) => toast.error(errorText(error)));
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ChipButton
          aria-label={`More actions for ${ref}`}
          className="w-6 justify-center px-0"
          onClick={(event) => event.stopPropagation()}
        >
          <Icon path={ICONS.more} size={14} />
        </ChipButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
        {item.kind === "issue" && viewer !== null ? (
          <DropdownMenuItem onSelect={toggleSelfAssign}>
            {assignedToMe ? "Unassign me" : "Assign to me"}
          </DropdownMenuItem>
        ) : null}
        {item.kind === "issue" ? (
          <DropdownMenuItem
            onSelect={() =>
              setIssueState(
                item.project,
                item.iid,
                item.state === "opened" ? "closed" : "open",
              ).catch((error: unknown) => toast.error(errorText(error)))
            }
          >
            {item.state === "opened" ? "Close issue" : "Reopen issue"}
          </DropdownMenuItem>
        ) : null}
        {item.kind === "issue" ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem onSelect={() => window.open(item.url, "_blank")}>
          Open in GitLab ↗
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            navigator.clipboard.writeText(item.url).then(
              () => toast.success("Link copied"),
              () => toast.error("Could not copy the link"),
            );
          }}
        >
          Copy link
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Inline state control for issues; merge requests change state on GitLab. */
function StatusCell({ item }: { item: Item }) {
  const { setIssueState } = useItemMutations();
  const [pending, setPending] = useState(false);
  if (item.kind === "mr") {
    return <StateStatus state={item.state} draft={item.draft} />;
  }
  const change = (next: "open" | "closed") => {
    if ((item.state === "opened") === (next === "open")) return;
    setPending(true);
    setIssueState(item.project, item.iid, next)
      .catch((error: unknown) => toast.error(errorText(error)))
      .finally(() => setPending(false));
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={pending}>
        <button
          type="button"
          className="rounded-full transition-opacity hover:opacity-80 disabled:opacity-50"
          onClick={(event) => event.stopPropagation()}
          aria-label={`Change issue #${item.iid} state, currently ${stateLabel(item.state)}`}
          aria-busy={pending}
        >
          <StateStatus state={item.state} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" onClick={(event) => event.stopPropagation()}>
        <DropdownMenuItem onSelect={() => change("open")}>
          <StateStatus state="opened" />
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => change("closed")}>
          <StateStatus state="closed" />
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Up to one name and a "+N", the way a Notion person cell fits a narrow column. */
function PeopleCell({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <span className="flex min-w-0 items-center gap-1.5" title={names.join(", ")}>
      <Person username={names[0]} />
      {names.length > 1 ? (
        <span className="shrink-0 text-xs text-muted-foreground">
          +{names.length - 1}
        </span>
      ) : null}
    </span>
  );
}

function ItemRow({
  item,
  links,
  showProject,
  onOpen,
}: {
  item: Item;
  links: ThreadLink[] | undefined;
  showProject: boolean;
  onOpen: () => void;
}) {
  const { spawn, spawningKey } = useSpawn();
  const viewer = useViewer();
  const { assigneesReview } = useUiSettings();
  const waiting = awaitsViewer(item, viewer, { assigneesReview });
  const busy = spawningKey === linkKey(item.kind, item.project, item.iid);
  return (
    <tr
      className="group cursor-pointer border-b border-border/70 outline-none hover:bg-state-hover focus-visible:bg-state-hover"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target === event.currentTarget) onOpen();
      }}
    >
      <td className={cn(CELL, STICKY_CELL, waiting && AWAITING_BAR)}>
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate font-medium text-foreground" title={item.title}>
            {item.title}
          </span>
          <ThreadPills links={links} />
        </span>
        <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center gap-1 bg-background pl-1 pr-1.5 opacity-0 shadow-[-12px_0_8px_-4px_var(--background)] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100">
          <ChipButton
            disabled={spawningKey !== null}
            title={item.kind === "issue" ? "Send agent" : "Review with agent"}
            aria-label={
              item.kind === "issue"
                ? `Send agent to issue #${item.iid}`
                : `Review merge request !${item.iid} with an agent`
            }
            className="w-6 justify-center px-0 text-sm"
            onClick={(event) => {
              event.stopPropagation();
              spawn(item.kind, item.project, item.iid);
            }}
          >
            {busy ? "…" : "⚡"}
          </ChipButton>
          <ChipButton
            aria-label={`Open ${MARKER[item.kind]}${item.iid}`}
            className="gap-1.5 px-2 text-[11px] font-semibold uppercase tracking-[0.06em]"
            onClick={(event) => {
              event.stopPropagation();
              onOpen();
            }}
          >
            <Icon path={ICONS.peek} size={13} />
            Open
          </ChipButton>
          <RowMenu item={item} />
        </span>
      </td>
      <td className={CELL}>
        <PeopleCell names={[item.author]} />
      </td>
      <td className={CELL}>
        <StatusCell item={item} />
      </td>
      {item.kind === "mr" ? (
        <td className={CELL}>
          <PeopleCell names={item.reviewers} />
        </td>
      ) : null}
      <td className={CELL}>
        <PeopleCell names={item.assignees} />
      </td>
      <td className={CELL}>
        <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
          <LabelTags labels={item.labels} max={3} />
        </span>
      </td>
      {showProject ? (
        <td className={cn(CELL, "truncate")} title={item.project}>
          {shortProject(item.project)}
        </td>
      ) : null}
      <td
        className={cn(CELL, "whitespace-nowrap text-foreground")}
        title={formatDateTime(item.updatedAt)}
      >
        {relativeTime(item.updatedAt)}
      </td>
      <td className={cn(CELL, "text-muted-foreground")}>
        {MARKER[item.kind]}
        {item.iid}
      </td>
    </tr>
  );
}

function ItemsTable({
  kind,
  items,
  error,
  hasFilter,
  showProject,
  onOpenItem,
  onNew,
}: {
  kind: Kind;
  items: Item[] | null;
  error: string | null;
  hasFilter: boolean;
  showProject: boolean;
  onOpenItem: (project: string, iid: number) => void;
  onNew?: () => void;
}) {
  const links = useLinks();
  const noun = kind === "mr" ? "merge requests" : "issues";
  const columns = 7 + (showProject ? 1 : 0) + (kind === "mr" ? 1 : 0);
  // The name keeps its width; everything else scrolls sideways under it.
  const { widths, resize } = useColumnWidths(kind);
  const visible: ColumnKey[] = [
    "name",
    "author",
    "status",
    ...(kind === "mr" ? (["reviewer"] as const) : []),
    "assignee",
    "labels",
    ...(showProject ? (["project"] as const) : []),
    "updated",
    "id",
  ];
  const tableWidth = visible.reduce((sum, column) => sum + widths[column], 0);

  let rows: React.ReactNode;
  if (error !== null) {
    rows = (
      <tr>
        <td colSpan={columns} className="py-4">
          <ErrorCallout error={error} />
        </td>
      </tr>
    );
  } else if (items === null) {
    rows = [0, 1, 2, 3, 4].map((row) => (
      <tr key={row} className="border-b border-border/70">
        {Array.from({ length: columns }, (_, cell) => (
          <td key={cell} className={CELL}>
            <Skeleton className={cell === 0 ? "h-3.5 w-3/4" : "h-3.5 w-2/3"} />
          </td>
        ))}
      </tr>
    ));
  } else if (items.length === 0) {
    rows = (
      <tr className="border-b border-border/70">
        <td colSpan={columns} className="h-9 px-2 text-sm text-muted-foreground">
          {hasFilter ? `No ${noun} match these filters.` : `No ${noun} yet.`}
        </td>
      </tr>
    );
  } else {
    rows = items.map((item) => (
      <ItemRow
        key={linkKey(item.kind, item.project, item.iid)}
        item={item}
        links={links[linkKey(kind, item.project, item.iid)]}
        showProject={showProject}
        onOpen={() => onOpenItem(item.project, item.iid)}
      />
    ));
  }

  return (
    <div className="overflow-x-auto">
      <table
        className="table-fixed border-collapse text-sm"
        style={{ width: tableWidth }}
      >
        <colgroup>
          {visible.map((column) => (
            <col key={column} style={{ width: widths[column] }} />
          ))}
        </colgroup>
        <thead>
          <tr className="border-b border-border/70">
            <HeaderCell icon={ICONS.title} className={STICKY_CELL} resize={resize("name")}>Name</HeaderCell>
            <HeaderCell icon={ICONS.user} resize={resize("author")}>Author</HeaderCell>
            <HeaderCell icon={ICONS.status} resize={resize("status")}>Status</HeaderCell>
            {kind === "mr" ? (
              <HeaderCell icon={ICONS.users} resize={resize("reviewer")}>Reviewer</HeaderCell>
            ) : null}
            <HeaderCell icon={ICONS.users} resize={resize("assignee")}>Assignee</HeaderCell>
            <HeaderCell icon={ICONS.list} resize={resize("labels")}>Labels</HeaderCell>
            {showProject ? (
              <HeaderCell icon={ICONS.folder} resize={resize("project")}>Project</HeaderCell>
            ) : null}
            <HeaderCell icon={ICONS.clock} resize={resize("updated")}>Updated</HeaderCell>
            <HeaderCell icon={ICONS.hash} resize={resize("id")}>ID</HeaderCell>
          </tr>
        </thead>
        <tbody>
          {rows}
          {onNew !== undefined ? (
            <tr
              className="cursor-pointer border-b border-border/70 text-muted-foreground transition-colors hover:bg-state-hover"
              onClick={onNew}
            >
              <td colSpan={columns} className="h-9 px-2">
                <span className="flex items-center gap-1.5">
                  <Icon path={ICONS.plus} />
                  New issue
                </span>
              </td>
            </tr>
          ) : null}
        </tbody>
        {items !== null && items.length > 0 ? (
          <tfoot>
            <tr>
              <td className="sticky left-0 h-9 bg-background px-2 text-right">
                <span className="text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground/70">
                  Count
                </span>
                <span className="ml-1.5 text-sm text-foreground">
                  {items.length}
                </span>
              </td>
              <td colSpan={columns - 1} />
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

/**
 * Saved views over the same filter grammar, drawn like a Notion database's
 * view tabs. "Review requests" means reviewer or assignee on someone else's
 * merge request, since teams use both fields for it.
 */
function QuickViews({
  kind,
  query,
  onQuery,
}: {
  kind: Kind;
  query: string;
  onQuery: (query: string) => void;
}) {
  const views =
    kind === "mr"
      ? [
          { key: "review", label: "Review requests", icon: ICONS.eye },
          { key: "author", label: "Mine", icon: ICONS.pen },
        ]
      : [
          { key: "assignee", label: "Assigned to me", icon: ICONS.userCheck },
          { key: "author", label: "Mine", icon: ICONS.pen },
        ];
  const isMe = (value: string) => value.toLowerCase() === "@me";
  const current =
    views.find((view) => queryTokens(query).some((t) => t.key === view.key && isMe(t.value)))?.key ?? "";
  const select = (key: string) => {
    const cleared = withoutQualifiers(query, (k, v) => views.some((view) => view.key === k) && isMe(v));
    onQuery(key === "" ? cleared : withQualifier(cleared, key, "@me"));
  };
  const tabs: { key: string; label: string; icon?: string }[] = [{ key: "", label: "All" }, ...views];
  return (
    <UnderlineTabs label="Views" className="mt-2">
      {tabs.map((tab) => (
        <UnderlineTab
          key={tab.key || "all"}
          active={current === tab.key}
          onClick={() => select(tab.key)}
          {...(tab.icon !== undefined ? { icon: tab.icon } : {})}
        >
          {tab.label}
        </UnderlineTab>
      ))}
    </UnderlineTabs>
  );
}

/** One database: title, view tabs, toolbar, filters, table. */
function DatabaseView({
  route,
  navigate,
  projects,
  query,
  onQuery,
}: {
  route: Route;
  navigate: (route: Route) => void;
  projects: ProjectInfo[];
  query: string;
  onQuery: (query: string) => void;
}) {
  const kind: Kind = route.view === "merge_requests" ? "mr" : "issue";
  const { items, error } = useItems({ kind });
  // Loads GitLab's label colors (and warms the filter menus) for every project.
  useDirectory(projects.map((entry) => entry.project), { people: false });
  const viewer = useViewer();
  const { assigneesReview } = useUiSettings();
  const parsed = useMemo(() => parseItemQuery(query), [query]);
  const filtered = useMemo(
    () =>
      items === null
        ? null
        : items.filter((item) => matchesItemQuery(item, parsed, viewer, { assigneesReview })),
    [items, parsed, viewer, assigneesReview],
  );
  const onNew = kind === "issue" ? () => navigate({ view: "new" }) : undefined;

  return (
    <div className="flex flex-col">
      <h1 className="pb-6 pt-2 text-[40px] font-bold leading-[1.2] text-foreground">
        GitLab
      </h1>
      <div className="flex flex-wrap items-center gap-1 pb-1.5" role="tablist">
        <DatabaseTabs
          active={kind === "mr" ? "merge_requests" : "issues"}
          navigate={navigate}
        />
        <span className="flex-1" />
        <SearchBox
          query={query}
          onQuery={onQuery}
          placeholder={kind === "mr" ? "Search merge requests…" : "Search issues…"}
        />
        {onNew !== undefined ? (
          <PrimaryButton className="ml-1" onClick={onNew}>
            New issue
          </PrimaryButton>
        ) : null}
      </div>
      <QuickViews kind={kind} query={query} onQuery={onQuery} />
      <div className="py-2.5">
        <FilterBar
          kind={kind}
          items={items}
          projects={projects}
          query={query}
          onQuery={onQuery}
        />
      </div>
      <ItemsTable
        kind={kind}
        items={filtered}
        error={error}
        hasFilter={query.trim().length > 0}
        showProject={projects.length > 1}
        onOpenItem={(project, iid) =>
          navigate(
            kind === "mr"
              ? { view: "merge_request", project, iid }
              : { view: "issue", project, iid },
          )
        }
        onNew={onNew}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Diffs. The host's code theme lives on <html> as data attributes plus the
// `dark` class, so the panel mirrors it into @pierre/diffs and follows a live
// theme switch instead of freezing whatever was set at mount.
// ---------------------------------------------------------------------------

interface CodeTheme {
  dark: string;
  light: string;
}

let hostCodeTheme: CodeTheme | null = null;
const hostCodeThemeListeners = new Set<() => void>();
let hostCodeThemeObserver: MutationObserver | null = null;

function getHostCodeTheme(): CodeTheme {
  hostCodeTheme ??= {
    dark: document.documentElement.dataset.bbCodeThemeDark ?? "pierre-dark",
    light: document.documentElement.dataset.bbCodeThemeLight ?? "pierre-light",
  };
  return hostCodeTheme;
}

/** One observer for the whole panel, however many diffs are mounted. */
function subscribeHostCodeTheme(onStoreChange: () => void): () => void {
  hostCodeThemeListeners.add(onStoreChange);
  hostCodeThemeObserver ??= new MutationObserver(() => {
    const current = getHostCodeTheme();
    const next: CodeTheme = {
      dark: document.documentElement.dataset.bbCodeThemeDark ?? "pierre-dark",
      light: document.documentElement.dataset.bbCodeThemeLight ?? "pierre-light",
    };
    if (next.dark === current.dark && next.light === current.light) return;
    hostCodeTheme = next;
    for (const listener of hostCodeThemeListeners) listener();
  });
  hostCodeThemeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-bb-code-theme-dark", "data-bb-code-theme-light"],
  });
  return () => {
    hostCodeThemeListeners.delete(onStoreChange);
  };
}

function useIsDarkTheme(): boolean {
  const [dark, setDark] = useState(() =>
    document.documentElement.classList.contains("dark"),
  );
  useEffect(() => {
    const observer = new MutationObserver(() =>
      setDark(document.documentElement.classList.contains("dark")),
    );
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);
  return dark;
}

/**
 * GitLab hands out bare hunks, so a `diff --git` header is synthesized for the
 * parser. A patch it can't parse still gets shown as text rather than nothing.
 */
function DiffPatch({ path, patch }: { path: string; patch: string }) {
  const dark = useIsDarkTheme();
  const codeTheme = useSyncExternalStore(
    subscribeHostCodeTheme,
    getHostCodeTheme,
    getHostCodeTheme,
  );
  const fileDiff = useMemo(() => {
    const normalized = patch.replace(/\r\n/g, "\n").trimEnd();
    if (normalized.length === 0) return null;
    const text = normalized.startsWith("diff --git")
      ? `${normalized}\n`
      : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${normalized}\n`;
    try {
      return parsePatchFiles(text)[0]?.files[0] ?? null;
    } catch {
      return null;
    }
  }, [path, patch]);
  const options = useMemo(
    () =>
      ({
        diffStyle: "unified",
        overflow: "scroll",
        disableFileHeader: true,
        themeType: dark ? "dark" : "light",
        theme: codeTheme,
      }) as const,
    [codeTheme, dark],
  );
  if (fileDiff === null) {
    return (
      <pre className="overflow-x-auto px-3 py-2 font-mono text-xs leading-5 text-foreground/80">
        {patch}
      </pre>
    );
  }
  return <FileDiff fileDiff={fileDiff} options={options} />;
}

// ---------------------------------------------------------------------------
// Property editors. The whole value cell is the trigger, as in Notion.
// ---------------------------------------------------------------------------

/** Edit a list of people (assignees or reviewers) in place, with search. */
function PeoplePicker({
  project,
  title,
  people,
  onToggle,
  stack = false,
  renderPerson,
}: {
  project: string;
  title: string;
  people: string[];
  onToggle: (username: string, assigned: boolean) => void;
  /** One person per line, for a narrow rail. */
  stack?: boolean;
  /** How a chosen person draws in the trigger; defaults to avatar and name. */
  renderPerson?: (username: string) => React.ReactNode;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const viewer = useViewer();
  const [users, setUsers] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (users !== null) return;
    rpc.call("assignableUsers", { project }).then(
      (result) => setUsers(result.users),
      (error: unknown) => setLoadError(errorText(error)),
    );
  }, [rpc, project, users]);

  return (
    <DropdownMenu onOpenChange={(open) => open && load()}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            PROPERTY_CONTROL_CLASS,
            stack && "flex-col items-start gap-y-1 px-1.5",
          )}
          aria-label={`Edit ${title.toLowerCase()}`}
        >
          {people.length === 0 ? (
            <EmptyValue />
          ) : (
            people.map((username) => (
              <Fragment key={username}>
                {renderPerson !== undefined ? (
                  renderPerson(username)
                ) : (
                  <Person username={username} />
                )}
              </Fragment>
            ))
          )}
        </button>
      </DropdownMenuTrigger>
      <SearchableMenuContent title={title} placeholder="Search people…">
        {(needle) => {
          if (loadError !== null) {
            return <DropdownMenuItem disabled>{loadError}</DropdownMenuItem>;
          }
          if (users === null) {
            return <DropdownMenuItem disabled>Loading…</DropdownMenuItem>;
          }
          // Whoever is already on the item stays listed, member or not; the
          // viewer and the chosen float to the top.
          const everyone = [...new Set([...people, ...users])];
          const rank = (name: string) =>
            Number(people.includes(name)) * 2 + Number(name === viewer);
          const visible = everyone
            .filter((name) => matchesQuery(needle, name))
            .sort((a, b) => rank(b) - rank(a) || a.localeCompare(b));
          if (visible.length === 0) return <NoMatches query={needle} />;
          return visible.map((username) => (
            <DropdownMenuCheckboxItem
              key={username}
              checked={people.includes(username)}
              onCheckedChange={(checked) => onToggle(username, checked === true)}
              onSelect={(event) => event.preventDefault()}
            >
              <Person username={username === viewer ? `${username} (me)` : username} />
            </DropdownMenuCheckboxItem>
          ));
        }}
      </SearchableMenuContent>
    </DropdownMenu>
  );
}

function LabelPicker({
  project,
  labels,
  onToggle,
}: {
  project: string;
  labels: string[];
  onToggle: (label: string, enabled: boolean) => void;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [available, setAvailable] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (available !== null) return;
    rpc.call("projectLabels", { project }).then(
      (result) => setAvailable(result.labels),
      (error: unknown) => setLoadError(errorText(error)),
    );
  }, [rpc, project, available]);

  return (
    <DropdownMenu onOpenChange={(open) => open && load()}>
      <DropdownMenuTrigger asChild>
        <button type="button" className={PROPERTY_CONTROL_CLASS} aria-label="Edit labels">
          {labels.length === 0 ? <EmptyValue /> : <LabelTags labels={labels} />}
        </button>
      </DropdownMenuTrigger>
      <SearchableMenuContent title="Labels" placeholder="Search labels…">
        {(needle) => {
          if (loadError !== null) {
            return <DropdownMenuItem disabled>{loadError}</DropdownMenuItem>;
          }
          if (available === null) {
            return <DropdownMenuItem disabled>Loading…</DropdownMenuItem>;
          }
          const visible = [...new Set([...labels, ...available])]
            .filter((label) => matchesQuery(needle, label))
            .sort(
              (a, b) =>
                Number(labels.includes(b)) - Number(labels.includes(a)) ||
                a.localeCompare(b),
            );
          if (visible.length === 0) return <NoMatches query={needle} />;
          return visible.map((label) => (
            <DropdownMenuCheckboxItem
              key={label}
              checked={labels.includes(label)}
              onCheckedChange={(checked) => onToggle(label, checked === true)}
              onSelect={(event) => event.preventDefault()}
            >
              <LabelTag label={label} />
            </DropdownMenuCheckboxItem>
          ));
        }}
      </SearchableMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------------------
// Issue page.
// ---------------------------------------------------------------------------

/** Adds or removes one entry, keeping order and dropping duplicates. */
function toggled(list: string[], entry: string, on: boolean): string[] {
  return on
    ? [...new Set([...list, entry])]
    : list.filter((existing) => existing !== entry);
}

function IssueDetailView({
  project,
  iid,
  onBack,
  onProject,
}: {
  project: string;
  iid: number;
  onBack: () => void;
  onProject: () => void;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const links = useLinks();
  const { spawn, spawningKey } = useSpawn();
  const { setIssueState, setAssignees, setLabels } = useItemMutations();
  useDirectory([project], { people: false });
  const issueKey = `issue:${project}#${iid}`;
  const [detail, setDetail] = useState<IssueDetail | null>(() =>
    cachedRead<IssueDetail>(issueKey),
  );
  const [error, setError] = useState<string | null>(null);
  // The latest detail, readable synchronously by the toggles below: a
  // setState updater runs later than the call that needs its result.
  const detailRef = useRef<IssueDetail | null>(null);
  detailRef.current = detail;

  const load = useCallback(() => {
    rpc.call("getIssue", { project, iid }).then(
      (result) => {
        cachedWrite(issueKey, result.issue);
        setDetail(result.issue);
        setError(null);
      },
      (err: unknown) => setError(errorText(err)),
    );
  }, [rpc, project, iid, issueKey]);
  useEffect(() => {
    setDetail(cachedRead<IssueDetail>(issueKey));
    load();
  }, [load, issueKey]);

  const changeState = useCallback(
    (next: "open" | "closed") => {
      setDetail((prev) =>
        prev === null
          ? prev
          : { ...prev, state: next === "closed" ? "closed" : "opened" },
      );
      setIssueState(project, iid, next).catch((err: unknown) => {
        toast.error(errorText(err));
        load();
      });
    },
    [setIssueState, project, iid, load],
  );

  const toggleAssignee = useCallback(
    (username: string, assigned: boolean) => {
      const current = detailRef.current;
      if (current === null) return;
      const next = toggled(current.assignees, username, assigned);
      detailRef.current = { ...current, assignees: next };
      setDetail(detailRef.current);
      setAssignees(project, iid, next).catch((err: unknown) => {
        toast.error(errorText(err));
        load();
      });
    },
    [setAssignees, project, iid, load],
  );

  const toggleLabel = useCallback(
    (label: string, enabled: boolean) => {
      const current = detailRef.current;
      if (current === null) return;
      const next = toggled(current.labels, label, enabled);
      detailRef.current = { ...current, labels: next };
      setDetail(detailRef.current);
      setLabels(project, iid, next).catch((err: unknown) => {
        toast.error(errorText(err));
        load();
      });
    },
    [setLabels, project, iid, load],
  );

  if (error !== null) return <ErrorCallout error={error} onRetry={load} />;
  if (detail === null) return <PageSkeleton />;

  const issueLinks = links[linkKey("issue", project, iid)];
  return (
    <div className="flex flex-col">
      <PageTopBar
        crumbs={[
          { label: "Issues", onClick: onBack },
          { label: shortProject(project), title: project, onClick: onProject },
          { label: `#${iid}` },
        ]}
        actions={
          <>
            <GhostButton
              disabled={spawningKey !== null}
              onClick={() => spawn("issue", project, iid)}
            >
              {spawningKey !== null ? "Starting…" : "⚡ Send agent"}
            </GhostButton>
            <GhostButton onClick={() => window.open(detail.url, "_blank")}>Open in GitLab ↗</GhostButton>
            <PageMoreMenu url={detail.url} />
          </>
        }
      />
      <article className="mx-auto w-full max-w-[960px] pb-8 pt-8">
        <h1 className="pb-2 text-[32px] font-bold leading-[1.2] text-foreground">
          {detail.title}
        </h1>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 pb-3 text-sm text-muted-foreground">
          <Person username={detail.author} />
          <span aria-hidden="true">·</span>
          <span title={formatDateTime(detail.updatedAt)}>updated {relativeTime(detail.updatedAt)}</span>
        </div>

        <div className="mb-6 flex flex-col gap-0.5 border-y border-border/70 py-1.5">
          <PropertyRow
            icon={ICONS.status}
            label="Status"
            control={
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={PROPERTY_CONTROL_CLASS} aria-label="State">
                    <StateStatus state={detail.state} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={() => changeState("open")}>
                    <StateStatus state="opened" />
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => changeState("closed")}>
                    <StateStatus state="closed" />
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            }
          />
          <PropertyRow
            icon={ICONS.users}
            label="Assignee"
            control={
              <PeoplePicker
                project={project}
                title="Assignees"
                people={detail.assignees}
                onToggle={toggleAssignee}
              />
            }
          />
          <PropertyRow
            icon={ICONS.list}
            label="Labels"
            control={
              <LabelPicker
                project={project}
                labels={detail.labels}
                onToggle={toggleLabel}
              />
            }
          />
          <PropertyRow icon={ICONS.folder} label="Project">
            <span title={project}>{project}</span>
          </PropertyRow>
          {issueLinks !== undefined && issueLinks.length > 0 ? (
            <PropertyRow icon={ICONS.bolt} label="Agents">
              <ThreadPills links={issueLinks} />
            </PropertyRow>
          ) : null}
        </div>

        <section className="flex flex-col gap-1.5 pb-8">
          <h2 className="text-base font-semibold text-foreground">Description</h2>
          <PageBody16 body={detail.body} />
        </section>
        <section className="flex flex-col gap-1.5">
          <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
            Comments {detail.notes.length > 0 ? <Counter>{detail.notes.length}</Counter> : null}
          </h2>
          <PageComments
            method="commentIssue"
            project={project}
            iid={iid}
            notes={detail.notes}
            onPosted={load}
          />
        </section>
      </article>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Merge-request page — the issue page's shape, plus pipeline, approvals,
// discussions, and diffs as toggle sections. One component serves the nav
// panel and the thread side panel (`compact`).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Pipelines. The rules for which button applies to which status live in
// lib/pipeline, shared with the server, so a button is enabled exactly when
// the server will accept the action.
// ---------------------------------------------------------------------------

/** Re-run `tick` every `ms` while `active`, only when the panel is visible. */
function usePolling(active: boolean, tick: () => void, ms = 8000) {
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") tick();
    }, ms);
    return () => clearInterval(timer);
  }, [active, tick, ms]);
}

function shortSha(sha: string): string {
  return sha.slice(0, 8);
}

function useOpenPipeline(): (project: string, id: number) => void {
  const bbNavigate = useBbNavigate();
  return useCallback(
    (project: string, id: number) =>
      bbNavigate.toPluginPanel(PANEL_PATH, {
        subPath: routeToSubPath({ view: "pipeline", project, id }),
      }),
    [bbNavigate],
  );
}

/**
 * Write actions on a project's pipelines. Each one toasts the outcome and
 * calls `onChanged` right away and again a moment later, because GitLab
 * reports the new job state a beat after it accepts the request.
 */
function usePipelineActions(project: string, onChanged: () => void) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [busy, setBusy] = useState<string | null>(null);
  const run = useCallback(
    async (key: string, success: string, call: () => Promise<unknown>) => {
      setBusy(key);
      try {
        await call();
        toast.success(success);
        onChanged();
        setTimeout(onChanged, 1500);
      } catch (error) {
        toast.error(errorText(error));
      } finally {
        setBusy(null);
      }
    },
    [onChanged],
  );
  return {
    busy,
    retryPipeline: (id: number) =>
      run(`pipeline-${id}`, "Retrying the failed jobs", () =>
        rpc.call("retryPipeline", { project, id }),
      ),
    cancelPipeline: (id: number) =>
      run(`pipeline-${id}`, "Cancelling the pipeline", () =>
        rpc.call("cancelPipeline", { project, id }),
      ),
    jobAction: (jobId: number, action: "retry" | "play" | "cancel") =>
      run(
        `job-${jobId}`,
        action === "play"
          ? "Job started"
          : action === "retry"
            ? "Job retried"
            : "Job cancelled",
        () => rpc.call("runJob", { project, jobId, action }),
      ),
  };
}

/** The tail of one job's log, with a way to read further back. */
function JobLog({
  project,
  jobId,
  lines: initialLines = 60,
}: {
  project: string;
  jobId: number;
  lines?: number;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [lines, setLines] = useState(initialLines);
  const [result, setResult] = useState<
    { log: string; truncated: boolean } | { error: string } | null
  >(null);
  useEffect(() => {
    let cancelled = false;
    rpc.call("getJobLog", { project, jobId, lines }).then(
      (value) => !cancelled && setResult(value),
      (error: unknown) => !cancelled && setResult({ error: errorText(error) }),
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, project, jobId, lines]);
  const logRef = useRef<HTMLPreElement>(null);
  // The reason a job failed is at the end of its log, so start there.
  useEffect(() => {
    const element = logRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
  }, [result]);
  if (result === null) return <Skeleton className="my-1 ml-7 h-24 w-[calc(100%-1.75rem)]" />;
  if ("error" in result) {
    return <ErrorCallout className="my-1 ml-7" error={result.error} />;
  }
  return (
    <div className="my-1 ml-7 flex flex-col gap-1">
      <pre ref={logRef} className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-foreground/[0.04] px-3 py-2 font-mono text-[12px] leading-[1.45] text-foreground">
        {result.log.length > 0 ? result.log : "(empty log)"}
      </pre>
      {lines < 2000 ? (
        <button
          type="button"
          className="self-start rounded-md px-1.5 py-0.5 text-sm text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          onClick={() => setLines((prev) => Math.min(2000, prev * 4))}
        >
          Show earlier lines
        </button>
      ) : null}
    </div>
  );
}

interface JobLike {
  id: number;
  name: string;
  /** GitLab's own word: failed, success, manual, … */
  status: string;
  stage?: string;
  url: string;
  durationSeconds?: number | null;
  allowFailure?: boolean;
}

function JobRow({
  project,
  job,
  defaultOpen,
  actions,
}: {
  project: string;
  job: JobLike;
  defaultOpen: boolean;
  actions: ReturnType<typeof usePipelineActions>;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const allowed = jobActions(job.status);
  const busy = actions.busy === `job-${job.id}`;
  const canAct = job.id > 0;
  return (
    <div className="group/job flex flex-col">
      <div className="flex h-9 items-center gap-2 rounded-md px-1 transition-colors hover:bg-state-hover">
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "Hide log" : "Show log"}
          disabled={!canAct}
          className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground disabled:opacity-30"
          onClick={() => setOpen((prev) => !prev)}
        >
          <ToggleCaret open={open} />
        </button>
        <span className="w-[116px] shrink-0">
          <PipelineStatus status={job.status} />
        </span>
        <span
          className="min-w-0 flex-1 truncate font-mono text-[13px] text-foreground"
          title={job.name}
        >
          {job.name}
          {job.allowFailure === true && job.status === "failed" ? (
            <span className="pl-2 font-sans text-xs text-muted-foreground">
              allowed to fail
            </span>
          ) : null}
        </span>
        {job.stage !== undefined && job.stage.length > 0 ? (
          <Tag className="hidden sm:inline-flex">{job.stage}</Tag>
        ) : null}
        <span className="hidden w-14 shrink-0 text-right text-xs text-muted-foreground sm:block">
          {formatDuration(job.durationSeconds)}
        </span>
        <span className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-focus-within/job:opacity-100 group-hover/job:opacity-100">
          {canAct && allowed.retry ? (
            <ChipButton disabled={busy} onClick={() => actions.jobAction(job.id, "retry")}>
              Retry
            </ChipButton>
          ) : null}
          {canAct && allowed.play ? (
            <ChipButton disabled={busy} onClick={() => actions.jobAction(job.id, "play")}>
              Play
            </ChipButton>
          ) : null}
          {canAct && allowed.cancel ? (
            <ChipButton disabled={busy} onClick={() => actions.jobAction(job.id, "cancel")}>
              Cancel
            </ChipButton>
          ) : null}
          {job.url.length > 0 ? (
            <a
              href={job.url}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${job.name} in GitLab`}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
            >
              <Icon path={ICONS.external} size={14} />
            </a>
          ) : null}
        </span>
      </div>
      {open && canAct ? <JobLog project={project} jobId={job.id} /> : null}
    </div>
  );
}

function JobList({
  project,
  jobs,
  actions,
}: {
  project: string;
  jobs: JobLike[];
  actions: ReturnType<typeof usePipelineActions>;
}) {
  // Failed jobs show their log up front, a few at most: the reason a
  // pipeline is red is the thing someone opened this page to find.
  const autoOpen = new Set(
    jobs.filter((job) => job.status === "failed").slice(0, 3).map((job) => job.id),
  );
  return (
    <div className="flex flex-col">
      {jobs.map((job) => (
        <JobRow
          key={job.id > 0 ? job.id : job.name}
          project={project}
          job={job}
          defaultOpen={autoOpen.has(job.id)}
          actions={actions}
        />
      ))}
    </div>
  );
}

/** Starts a pipeline on a branch or tag, or the merge-request pipeline. */
function RunPipelineDialog({
  project,
  defaultRef,
  mergeRequestIid,
  open,
  onOpenChange,
}: {
  project: string;
  defaultRef: string;
  mergeRequestIid?: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const openPipeline = useOpenPipeline();
  const [ref, setRef] = useState(defaultRef);
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    if (open) setRef(defaultRef);
  }, [open, defaultRef]);
  const start = () => {
    if (starting) return;
    setStarting(true);
    const refValue = ref.trim();
    rpc
      .call("runPipeline", {
        project,
        ...(mergeRequestIid !== undefined
          ? { mergeRequestIid }
          : refValue.length > 0
            ? { ref: refValue }
            : {}),
      })
      .then((started) => {
        toast.success(`Pipeline #${started.id} started`);
        onOpenChange(false);
        openPipeline(project, started.id);
      })
      .catch((error: unknown) => toast.error(errorText(error)))
      .finally(() => setStarting(false));
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_SHELL}>
        <DialogHeader className={DIALOG_HEAD}>
          <DialogIcon>▶️</DialogIcon>
          <div className="min-w-0">
            <DialogTitle className={DIALOG_TITLE}>Run pipeline</DialogTitle>
            <DialogDescription className={DIALOG_LEAD}>
              {mergeRequestIid !== undefined
                ? `Starts the merge-request pipeline for !${mergeRequestIid}.`
                : `Starts a new pipeline in ${shortProject(project)}.`}
            </DialogDescription>
          </div>
        </DialogHeader>
        {mergeRequestIid === undefined ? (
          <label className={cn(DIALOG_BODY, "flex-col text-sm")}>
            <span className="text-muted-foreground">Branch or tag</span>
            <input
              value={ref}
              onChange={(event) => setRef(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") start();
              }}
              placeholder={defaultRef.length > 0 ? defaultRef : "default branch"}
              autoFocus
              spellCheck={false}
              className="h-8 rounded-md border border-border bg-transparent px-2.5 font-mono text-[13px] text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </label>
        ) : null}
        <DialogFooter className={DIALOG_FOOTER}>
          <SecondaryButton onClick={() => onOpenChange(false)}>Cancel</SecondaryButton>
          <PrimaryButton disabled={starting} onClick={start}>
            {starting ? "Starting…" : "Run pipeline"}
          </PrimaryButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// The pipeline page.
// ---------------------------------------------------------------------------

function PipelineDetailView({
  project,
  id,
  onBack,
  onProject,
}: {
  project: string;
  id: number;
  onBack: () => void;
  onProject: () => void;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const bbNavigate = useBbNavigate();
  type PipelineData = {
    pipeline: PipelineDetail;
    jobs: PipelineJob[];
    mergeRequestIid: number | null;
  };
  const pipelineKey = `pipeline:${project}#${id}`;
  const [data, setData] = useState<PipelineData | null>(() =>
    cachedRead<PipelineData>(pipelineKey),
  );
  const [error, setError] = useState<string | null>(null);
  const [runOpen, setRunOpen] = useState(false);

  const load = useCallback(() => {
    rpc.call("getPipeline", { project, id }).then(
      (value) => {
        cachedWrite(pipelineKey, value);
        setData(value);
        setError(null);
      },
      (err: unknown) => setError(errorText(err)),
    );
  }, [rpc, project, id, pipelineKey]);
  useEffect(() => {
    setData(cachedRead<PipelineData>(pipelineKey));
    load();
  }, [load, pipelineKey]);
  // GitLab pushes nothing to the panel, so a live pipeline is polled.
  usePolling(data !== null && !isTerminalPipelineStatus(data.pipeline.status), load);
  const actions = usePipelineActions(project, load);

  if (error !== null) return <ErrorCallout error={error} onRetry={load} />;
  if (data === null) return <PageSkeleton />;
  const { pipeline, jobs, mergeRequestIid } = data;
  const canRetry = retryableJobs(jobs).length > 0;
  const canCancel = !isTerminalPipelineStatus(pipeline.status);
  const busy = actions.busy === `pipeline-${pipeline.id}`;

  return (
    <div className="flex flex-col">
      <PageTopBar
        crumbs={[
          { label: "Pipelines", onClick: onBack },
          { label: shortProject(project), title: project, onClick: onProject },
          { label: `#${pipeline.id}` },
        ]}
        actions={
          <>
            <GhostButton onClick={() => window.open(pipeline.url, "_blank")}>Open in GitLab ↗</GhostButton>
            <PageMoreMenu url={pipeline.url} />
          </>
        }
      />
      <article className="mx-auto w-full max-w-[960px] pb-8 pt-8">
        <h1 className="pb-2 text-[32px] font-bold leading-[1.2] text-foreground">
          Pipeline #{pipeline.id}
        </h1>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 pb-4 text-sm text-muted-foreground">
          <PipelineStatus status={pipeline.status} />
          {mergeRequestIid !== null ? (
            <button
              type="button"
              className="inline-flex"
              title={`Open merge request !${mergeRequestIid}`}
              onClick={() =>
                bbNavigate.toPluginPanel(PANEL_PATH, {
                  subPath: routeToSubPath({ view: "merge_request", project, iid: mergeRequestIid }),
                })
              }
            >
              <Tag className="cursor-pointer font-mono">!{mergeRequestIid}</Tag>
            </button>
          ) : (
            <CopyText value={pipeline.ref} />
          )}
          <CopyText value={pipeline.sha} variant="plain">{shortSha(pipeline.sha)}</CopyText>
          {pipeline.source.length > 0 ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{pipeline.source.replace(/_/g, " ")}</span>
            </>
          ) : null}
          {pipeline.user.length > 0 ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1.5">by <Person username={pipeline.user} /></span>
            </>
          ) : null}
          {pipeline.durationSeconds !== null ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{formatDuration(pipeline.durationSeconds)}</span>
            </>
          ) : null}
          <span aria-hidden="true">·</span>
          <span title={formatDateTime(pipeline.createdAt)}>{relativeTime(pipeline.createdAt)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2 pb-6">
          <span className="text-sm text-muted-foreground">
            {jobs.filter((job) => job.status === "success").length} of {jobs.length} jobs passed
          </span>
          <span className="flex-1" />
          {canCancel ? (
            <GhostButton disabled={busy} onClick={() => actions.cancelPipeline(pipeline.id)}>
              Cancel
            </GhostButton>
          ) : null}
          {canRetry ? (
            <SecondaryButton disabled={busy} onClick={() => actions.retryPipeline(pipeline.id)}>
              Retry failed
            </SecondaryButton>
          ) : null}
          <PrimaryButton onClick={() => setRunOpen(true)}>Run again</PrimaryButton>
        </div>

        <div className="flex flex-col gap-2 border-t border-border/70 pt-6">
          {pipeline.yamlErrors !== null && pipeline.yamlErrors.length > 0 ? (
            <Callout icon="⚠️">
              <p className="font-medium text-foreground">The CI configuration is invalid</p>
              <p className="whitespace-pre-wrap font-mono text-[13px] text-muted-foreground">
                {pipeline.yamlErrors}
              </p>
            </Callout>
          ) : null}
          {jobs.length === 0 ? (
            <Callout icon="💡">
              GitLab created no jobs for this pipeline, which usually means a CI
              configuration or rules error.{" "}
              <a href={pipeline.url} target="_blank" rel="noreferrer" className="underline">
                Open it in GitLab ↗
              </a>
            </Callout>
          ) : (
            <>
              <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
                Jobs <Counter>{jobs.length}</Counter>
              </h2>
              <JobList project={project} jobs={jobs} actions={actions} />
            </>
          )}
        </div>
      </article>
      <RunPipelineDialog
        project={project}
        defaultRef={mergeRequestIid === null ? pipeline.ref : ""}
        {...(mergeRequestIid === null ? {} : { mergeRequestIid })}
        open={runOpen}
        onOpenChange={setRunOpen}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// The pipelines database view.
// ---------------------------------------------------------------------------

function PipelinesView({
  navigate,
  projects,
}: {
  navigate: (route: Route) => void;
  projects: ProjectInfo[];
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const openPipeline = useOpenPipeline();
  // The tracked projects arrive after the first render, so the choice is
  // only remembered once the user makes it.
  const [picked, setProject] = useSticky<string | null>("pipelines:project", null);
  const project = picked ?? projects[0]?.project ?? "";
  const [status, setStatus] = useSticky<string | null>("pipelines:status", null);
  const [search, setSearch] = useSticky("pipelines:search", "");
  const [runOpen, setRunOpen] = useState(false);
  type PipelineList = { pipelines: PipelineSummary[]; defaultBranch: string };
  const listKey = `pipelines:${project}`;
  const [data, setData] = useState<PipelineList | null>(() =>
    cachedRead<PipelineList>(listKey),
  );
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (project.length === 0) return;
    rpc.call("listPipelines", { project, limit: 50 }).then(
      (value) => {
        cachedWrite(listKey, value);
        setData(value);
        setError(null);
      },
      (err: unknown) => setError(errorText(err)),
    );
  }, [rpc, project, listKey]);
  useEffect(() => {
    setData(cachedRead<PipelineList>(listKey));
    load();
  }, [load, listKey]);
  usePolling(
    data?.pipelines.some((entry) => !isTerminalPipelineStatus(entry.status)) === true,
    load,
    10000,
  );

  const statuses = useMemo(
    () => [...new Set((data?.pipelines ?? []).map((entry) => entry.status))].sort(),
    [data],
  );
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (data?.pipelines ?? []).filter(
      (entry) =>
        (status === null || entry.status === status) &&
        (needle.length === 0 ||
          `#${entry.id} ${entry.ref} ${entry.sha}`.toLowerCase().includes(needle)),
    );
  }, [data, status, search]);

  return (
    <div className="flex flex-col">
      <h1 className="pb-6 pt-2 text-[40px] font-bold leading-[1.2] text-foreground">
        GitLab
      </h1>
      <div className="flex flex-wrap items-center gap-1 pb-1.5" role="tablist">
        <DatabaseTabs active="pipelines" navigate={navigate} />
        <span className="flex-1" />
        <SearchField value={search} onChange={setSearch} placeholder="Search ref or commit…" label="Search pipelines" />
        <PrimaryButton className="ml-1" onClick={() => setRunOpen(true)}>
          Run pipeline
        </PrimaryButton>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 py-2.5">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <FilterPill
              active={status !== null}
              icon={ICONS.status}
              removeLabel="Remove the status filter"
              onRemove={() => setStatus(null)}
            >
              {status === null ? "Status" : `Status: ${status.replace(/_/g, " ")}`}
            </FilterPill>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-52">
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              Status
            </DropdownMenuLabel>
            {statuses.map((entry) => (
              <DropdownMenuCheckboxItem
                key={entry}
                checked={status === entry}
                onCheckedChange={(checked) => setStatus(checked === true ? entry : null)}
                onSelect={(event) => event.preventDefault()}
              >
                <PipelineStatus status={entry} />
              </DropdownMenuCheckboxItem>
            ))}
            {statuses.length === 0 ? (
              <DropdownMenuItem disabled>No pipelines yet</DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {projects.length > 1 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <FilterPill active icon={ICONS.folder}>
                {shortProject(project)}
              </FilterPill>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60">
              {projects.map((entry) => (
                <DropdownMenuItem
                  key={entry.project}
                  onSelect={() => setProject(entry.project)}
                >
                  {entry.project}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {status !== null ? (
          <ResetButton onClick={() => setStatus(null)} />
        ) : null}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[820px] table-fixed border-collapse text-sm">
          <colgroup>
            <col className="w-[170px]" />
            <col className="w-[130px]" />
            <col />
            <col className="w-[130px]" />
            <col className="w-[100px]" />
            <col className="w-[96px]" />
          </colgroup>
          <thead>
            <tr className="border-b border-border/70">
              <HeaderCell icon={ICONS.title}>Pipeline</HeaderCell>
              <HeaderCell icon={ICONS.status}>Status</HeaderCell>
              <HeaderCell icon={ICONS.branch}>Ref</HeaderCell>
              <HeaderCell icon={ICONS.bolt}>Source</HeaderCell>
              <HeaderCell icon={ICONS.hash}>Commit</HeaderCell>
              <HeaderCell icon={ICONS.clock}>Updated</HeaderCell>
            </tr>
          </thead>
          <tbody>
            {error !== null ? (
              <tr>
                <td colSpan={6} className="py-4">
                  <ErrorCallout error={error} />
                </td>
              </tr>
            ) : data === null ? (
              [0, 1, 2, 3, 4].map((row) => (
                <tr key={row} className="border-b border-border/70">
                  {Array.from({ length: 6 }, (_, cell) => (
                    <td key={cell} className={CELL}>
                      <Skeleton className="h-3.5 w-2/3" />
                    </td>
                  ))}
                </tr>
              ))
            ) : shown.length === 0 ? (
              <tr className="border-b border-border/70">
                <td colSpan={6} className="h-9 px-2 text-sm text-muted-foreground">
                  {data.pipelines.length === 0
                    ? "No pipelines yet."
                    : "No pipelines match these filters."}
                </td>
              </tr>
            ) : (
              shown.map((entry) => {
                const mrIid = mergeRequestIidFromRef(entry.ref);
                const open = () => openPipeline(project, entry.id);
                return (
                  <tr
                    key={entry.id}
                    tabIndex={0}
                    className="group cursor-pointer border-b border-border/70 outline-none focus-visible:bg-state-hover"
                    onClick={open}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") open();
                    }}
                  >
                    <td className={cn(CELL, "font-medium text-foreground")}>
                      #{entry.id}
                    </td>
                    <td className={CELL}>
                      <PipelineStatus status={entry.status} />
                    </td>
                    <td className={CELL}>
                      {mrIid !== null ? (
                        <Tag className="max-w-full font-mono text-[13px]" title={entry.ref}>
                          !{mrIid}
                        </Tag>
                      ) : (
                        <CopyText value={entry.ref} />
                      )}
                    </td>
                    <td className={cn(CELL, "truncate text-muted-foreground")}>
                      {entry.source.replace(/_/g, " ")}
                    </td>
                    <td className={cn(CELL, "font-mono text-[13px]")}>
                      <CopyText value={entry.sha} variant="plain">{shortSha(entry.sha)}</CopyText>
                    </td>
                    <td
                      className={cn(CELL, "whitespace-nowrap")}
                      title={formatDateTime(entry.updatedAt)}
                    >
                      {relativeTime(entry.updatedAt)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
          {data !== null && shown.length > 0 ? (
            <tfoot>
              <tr>
                <td className="h-9 px-2 text-right">
                  <span className="text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground/70">
                    Count
                  </span>
                  <span className="ml-1.5 text-sm text-foreground">{shown.length}</span>
                </td>
                <td colSpan={5} />
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      <RunPipelineDialog
        project={project}
        defaultRef={data?.defaultBranch ?? ""}
        open={runOpen}
        onOpenChange={setRunOpen}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Branches: one row per branch with the three things people ask about it —
// who touched it last, does it have a merge request, is CI green.
// ---------------------------------------------------------------------------

interface BranchRow {
  name: string;
  isDefault: boolean;
  protected: boolean;
  merged: boolean;
  url: string;
  commit: {
    sha: string;
    title: string;
    author: string;
    date: string;
    url: string;
  } | null;
  mergeRequest: { iid: number; title: string; draft: boolean } | null;
  pipeline: { id: number; status: string } | null;
}

type BranchFilter = "all" | "with-mr" | "no-mr" | "stale" | "merged";

const STALE_DAYS = 30;

function daysSince(iso: string): number {
  const then = Date.parse(iso);
  return Number.isNaN(then) ? 0 : (Date.now() - then) / 86_400_000;
}

/** GitLab's "new merge request" page for a branch, from the branch's own URL. */
function newMergeRequestUrl(branch: BranchRow): string | null {
  const marker = "/-/tree/";
  const at = branch.url.indexOf(marker);
  if (at < 0) return null;
  return `${branch.url.slice(0, at)}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(branch.name)}`;
}

function BranchesView({
  navigate,
  projects,
}: {
  navigate: (route: Route) => void;
  projects: ProjectInfo[];
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const bbNavigate = useBbNavigate();
  const openPipeline = useOpenPipeline();
  const [picked, setProject] = useSticky<string | null>("branches:project", null);
  const project = picked ?? projects[0]?.project ?? "";
  const [search, setSearch] = useSticky("branches:search", "");
  const [serverSearch, setServerSearch] = useState(search);
  const [filter, setFilter] = useSticky<BranchFilter>("branches:filter", "all");
  const [runFor, setRunFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useDirectory(project.length > 0 ? [project] : [], { people: false });
  const branchesKey = `branches:${project}:${serverSearch.trim()}`;
  const [branches, setBranches] = useState<BranchRow[] | null>(() =>
    cachedRead<BranchRow[]>(branchesKey),
  );

  // The search box asks GitLab, so a repository with thousands of branches
  // is still searchable; the filters below only narrow what came back.
  useEffect(() => {
    const timer = setTimeout(() => setServerSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const load = useCallback(() => {
    if (project.length === 0) return;
    rpc
      .call("listBranches", {
        project,
        limit: 100,
        ...(serverSearch.trim().length > 0 ? { search: serverSearch.trim() } : {}),
      })
      .then(
        (value) => {
          cachedWrite(branchesKey, value.branches);
          setBranches(value.branches);
          setError(null);
        },
        (err: unknown) => setError(errorText(err)),
      );
  }, [rpc, project, serverSearch, branchesKey]);
  useEffect(() => {
    setBranches(cachedRead<BranchRow[]>(branchesKey));
    load();
  }, [load, branchesKey]);

  const defaultBranch = branches?.find((entry) => entry.isDefault)?.name ?? "";
  const shown = useMemo(() => {
    const rows = (branches ?? []).filter((entry) => {
      switch (filter) {
        case "with-mr":
          return entry.mergeRequest !== null;
        case "no-mr":
          return entry.mergeRequest === null && !entry.isDefault;
        case "stale":
          return (
            !entry.isDefault &&
            entry.commit !== null &&
            daysSince(entry.commit.date) > STALE_DAYS
          );
        case "merged":
          return entry.merged && !entry.isDefault;
        default:
          return true;
      }
    });
    // The default branch first, then newest activity.
    return rows.sort(
      (a, b) =>
        Number(b.isDefault) - Number(a.isDefault) ||
        Date.parse(b.commit?.date ?? "") - Date.parse(a.commit?.date ?? "") ||
        a.name.localeCompare(b.name),
    );
  }, [branches, filter]);

  const filters: Array<{ id: BranchFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "with-mr", label: "With open MR" },
    { id: "no-mr", label: "No MR" },
    { id: "stale", label: `Stale > ${STALE_DAYS}d` },
    { id: "merged", label: "Merged" },
  ];

  return (
    <div className="flex flex-col">
      <h1 className="pb-6 pt-2 text-[40px] font-bold leading-[1.2] text-foreground">
        GitLab
      </h1>
      <div className="flex flex-wrap items-center gap-1 pb-1.5" role="tablist">
        <DatabaseTabs active="branches" navigate={navigate} />
        <span className="flex-1" />
        <SearchField value={search} onChange={setSearch} placeholder="Search branches…" label="Search branches" />
      </div>
      <UnderlineTabs label="Branch views" className="mt-2">
        {filters.map((entry) => (
          <UnderlineTab key={entry.id} active={filter === entry.id} onClick={() => setFilter(entry.id)}>
            {entry.label}
          </UnderlineTab>
        ))}
      </UnderlineTabs>
      <div className="flex flex-wrap items-center gap-1.5 py-2.5 empty:hidden">
        {projects.length > 1 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <FilterPill active icon={ICONS.folder}>
                {shortProject(project)}
              </FilterPill>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60">
              {projects.map((entry) => (
                <DropdownMenuItem key={entry.project} onSelect={() => setProject(entry.project)}>
                  {entry.project}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1120px] table-fixed border-collapse text-sm">
          <colgroup>
            <col className="w-[240px]" />
            <col />
            <col className="w-[170px]" />
            <col className="w-[100px]" />
            <col className="w-[84px]" />
            <col className="w-[110px]" />
            <col className="w-[196px]" />
          </colgroup>
          <thead>
            <tr className="border-b border-border/70">
              <HeaderCell icon={ICONS.branch}>Branch</HeaderCell>
              <HeaderCell icon={ICONS.title}>Last commit</HeaderCell>
              <HeaderCell icon={ICONS.user}>Author</HeaderCell>
              <HeaderCell icon={ICONS.clock}>Updated</HeaderCell>
              <HeaderCell icon={ICONS.pipeline}>MR</HeaderCell>
              <HeaderCell icon={ICONS.status}>Pipeline</HeaderCell>
              <HeaderCell
                icon={ICONS.bolt}
                className="sticky right-0 bg-background shadow-[-12px_0_8px_-4px_var(--background)]"
              >
                Actions
              </HeaderCell>
            </tr>
          </thead>
          <tbody>
            {error !== null ? (
              <tr>
                <td colSpan={7} className="py-4">
                  <ErrorCallout error={error} />
                </td>
              </tr>
            ) : branches === null ? (
              [0, 1, 2, 3, 4].map((row) => (
                <tr key={row} className="border-b border-border/70">
                  {Array.from({ length: 7 }, (_, cell) => (
                    <td key={cell} className={CELL}>
                      <Skeleton className="h-3.5 w-2/3" />
                    </td>
                  ))}
                </tr>
              ))
            ) : shown.length === 0 ? (
              <tr className="border-b border-border/70">
                <td colSpan={7} className="h-9 px-2 text-sm text-muted-foreground">
                  No branches match.
                </td>
              </tr>
            ) : (
              shown.map((branch) => {
                const createUrl = newMergeRequestUrl(branch);
                const openMr = () =>
                  branch.mergeRequest !== null &&
                  bbNavigate.toPluginPanel(PANEL_PATH, {
                    subPath: routeToSubPath({
                      view: "merge_request",
                      project,
                      iid: branch.mergeRequest.iid,
                    }),
                  });
                return (
                  <tr key={branch.name} className="group border-b border-border/70">
                    <td className={CELL}>
                      <span className="flex min-w-0 items-center gap-1.5">
                        <CopyText value={branch.name} variant="plain" className="font-medium text-foreground" />
                        {branch.isDefault ? <Tag>default</Tag> : null}
                        {branch.protected && !branch.isDefault ? <Tag>protected</Tag> : null}
                        {branch.merged && !branch.isDefault ? <Tag>merged</Tag> : null}
                      </span>
                    </td>
                    <td className={cn(CELL, "truncate")} title={branch.commit?.title}>
                      {branch.commit?.title}
                    </td>
                    <td className={CELL}>
                      {branch.commit !== null && branch.commit.author.length > 0 ? (
                        <Person username={branch.commit.author} />
                      ) : null}
                    </td>
                    <td
                      className={cn(CELL, "whitespace-nowrap")}
                      title={branch.commit !== null ? formatDateTime(branch.commit.date) : undefined}
                    >
                      {branch.commit !== null ? relativeTime(branch.commit.date) : ""}
                    </td>
                    <td className={CELL}>
                      {branch.mergeRequest !== null ? (
                        <button
                          type="button"
                          className="flex min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-state-hover"
                          title={branch.mergeRequest.title}
                          onClick={openMr}
                        >
                          <span className="font-medium text-foreground">!{branch.mergeRequest.iid}</span>
                          {branch.mergeRequest.draft ? <Tag>draft</Tag> : null}
                        </button>
                      ) : null}
                    </td>
                    <td className={CELL}>
                      {branch.pipeline !== null ? (
                        <button
                          type="button"
                          className="rounded-full transition-opacity hover:opacity-80"
                          title={`Pipeline #${branch.pipeline.id}`}
                          onClick={() => openPipeline(project, branch.pipeline?.id ?? 0)}
                        >
                          <PipelineStatus status={branch.pipeline.status} />
                        </button>
                      ) : null}
                    </td>
                    <td className={cn(CELL, "sticky right-0 bg-background shadow-[-12px_0_8px_-4px_var(--background)]")}>
                      <span className="flex items-center gap-1.5">
                        {branch.mergeRequest !== null ? (
                          <ChipButton onClick={openMr}>Open MR</ChipButton>
                        ) : !branch.isDefault && !branch.merged && createUrl !== null ? (
                          <ChipButton onClick={() => window.open(createUrl, "_blank")}>
                            Create MR ↗
                          </ChipButton>
                        ) : null}
                        <ChipButton onClick={() => setRunFor(branch.name)}>Run pipeline</ChipButton>
                      </span>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
          {branches !== null && shown.length > 0 ? (
            <tfoot>
              <tr>
                <td className="h-9 px-2 text-right">
                  <span className="text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground/70">
                    Count
                  </span>
                  <span className="ml-1.5 text-sm text-foreground">{shown.length}</span>
                  {branches.length >= 100 ? (
                    <span className="ml-1.5 text-xs text-muted-foreground">
                      (first 100; search to narrow)
                    </span>
                  ) : null}
                </td>
                <td colSpan={6} />
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      <RunPipelineDialog
        project={project}
        defaultRef={runFor ?? defaultBranch}
        open={runFor !== null}
        onOpenChange={(open) => {
          if (!open) setRunFor(null);
        }}
      />
    </div>
  );
}

/** Issues / Merge requests / Pipelines: the database's view tabs. */
function DatabaseTabs({
  active,
  navigate,
}: {
  active: "issues" | "merge_requests" | "pipelines" | "branches";
  navigate: (route: Route) => void;
}) {
  return (
    <>
      <ViewTab
        icon={ICONS.table}
        active={active === "issues"}
        onClick={() => navigate({ view: "issues" })}
      >
        Issues
      </ViewTab>
      <ViewTab
        icon={ICONS.branch}
        active={active === "merge_requests"}
        onClick={() => navigate({ view: "merge_requests" })}
      >
        Merge requests
      </ViewTab>
      <ViewTab
        icon={ICONS.pipeline}
        active={active === "pipelines"}
        onClick={() => navigate({ view: "pipelines" })}
      >
        Pipelines
      </ViewTab>
      <ViewTab
        icon={ICONS.commit}
        active={active === "branches"}
        onClick={() => navigate({ view: "branches" })}
      >
        Branches
      </ViewTab>
    </>
  );
}

/**
 * A discussion: an inline review thread, a general thread, or a standalone
 * comment. Each can be answered in place, which posts into the same GitLab
 * thread instead of starting a new top-level comment, and a thread can be
 * resolved or reopened.
 */
function ThreadCard({
  project,
  iid,
  discussion,
  onChanged,
  noteReactions,
  onReact,
}: {
  project: string;
  iid: number;
  discussion: Discussion;
  onChanged: () => void;
  noteReactions?: Record<string, Reaction[]>;
  onReact?: (noteId: number | null, name: string, on: boolean) => void;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [replying, setReplying] = useState(false);
  const [body, setBody] = useState("");
  const [posting, setPosting] = useState(false);
  const [resolving, setResolving] = useState(false);
  const ready = body.trim().length > 0;

  // Open threads start expanded, resolved ones folded. The last choice sticks
  // per thread; resolving or reopening it puts the default back.
  const foldKey = `gitlab-ui:thread-fold:${project}!${iid}:${discussion.id}`;
  const seenKey = `gitlab-ui:thread-seen:${project}!${iid}:${discussion.id}`;
  const [choice, setChoice] = useState<boolean | null>(() => {
    const stored = readStored(foldKey);
    return stored === "open" ? true : stored === "closed" ? false : null;
  });
  const expanded = choice ?? !discussion.resolved;
  const count = discussion.notes.length;
  const seenStored = readStored(seenKey);
  // Comments that arrived while the thread was folded show as "new" on its row.
  const fresh = expanded || seenStored === null ? 0 : Math.max(0, count - Number(seenStored));
  useEffect(() => {
    if (expanded || seenStored === null) writeStored(seenKey, String(count));
  }, [expanded, seenStored, count, seenKey]);
  const toggle = () => {
    const next = !expanded;
    setChoice(next);
    writeStored(foldKey, next ? "open" : "closed");
  };
  const clearChoice = () => {
    setChoice(null);
    writeStored(foldKey, "");
  };

  const refresh = () => {
    onChanged();
    // GitLab lists the new note a moment after it accepts it.
    setTimeout(onChanged, 1200);
  };
  const reply = () => {
    if (!ready || posting) return;
    setPosting(true);
    rpc
      .call("replyToDiscussion", { project, iid, discussionId: discussion.id, body })
      .then(() => {
        setBody("");
        setReplying(false);
        toast.success("Reply posted");
        refresh();
      })
      .catch((error: unknown) => toast.error(errorText(error)))
      .finally(() => setPosting(false));
  };
  const toggleResolved = () => {
    setResolving(true);
    rpc
      .call("setDiscussionResolved", {
        project,
        iid,
        discussionId: discussion.id,
        resolved: !discussion.resolved,
      })
      .then(() => {
        toast.success(discussion.resolved ? "Thread reopened" : "Thread resolved");
        clearChoice();
        refresh();
      })
      .catch((error: unknown) => toast.error(errorText(error)))
      .finally(() => setResolving(false));
  };

  const place =
    discussion.path.length > 0
      ? `${discussion.path}${discussion.line !== null ? `:${discussion.line}` : ""}`
      : null;
  // The head line is plain text: bot HTML comments and markdown marks come out.
  const summary = (discussion.notes[0]?.body ?? "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/[`*_#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const authors = [...new Set(discussion.notes.map((note) => note.author).filter((name) => name.length > 0))];

  // One grid for the whole card: 16px card padding, and the text column starts
  // 48px in (16px padding + 24px avatar + 8px gap). Reactions, the reply field
  // and the footer labels all start there.
  const footer = "flex items-center gap-2 border-t border-border/70 py-3 pl-12 pr-4";
  return (
    <div className={cn(CARD, "overflow-hidden")}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={toggle}
        className={cn(
          "flex min-h-10 w-full items-center gap-2.5 px-4 py-2.5 text-left text-sm transition-colors hover:bg-foreground/[0.06]",
          expanded && "border-b border-border/70",
        )}
      >
        <ToggleCaret open={expanded} />
        {place !== null ? (
          <span className="max-w-[40%] shrink truncate font-mono text-[13px] text-muted-foreground" title={place}>
            {place}
          </span>
        ) : null}
        {discussion.resolvable ? (
          discussion.resolved ? (
            <Tag color="green">Resolved</Tag>
          ) : (
            <Tag color="orange">Unresolved</Tag>
          )
        ) : null}
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>
        {fresh > 0 ? (
          <Counter tone="info">{fresh} new</Counter>
        ) : null}
        <span className="flex shrink-0 -space-x-1.5">
          {authors.slice(0, 3).map((name) => (
            <Avatar key={name} username={name} size={20} className="ring-2 ring-background" />
          ))}
        </span>
        <span className="w-4 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{count}</span>
      </button>

      {expanded ? (
        <>
          {discussion.notes.map((note, index) => (
            <div key={`${note.createdAt}-${index}`} className={cn("px-4 py-1", index > 0 && "border-t border-border/70")}>
              <CommentItem note={note} />
              {onReact !== undefined && note.id > 0 ? (
                <ReactionBar
                  reactions={noteReactions?.[String(note.id)] ?? []}
                  fixed={false}
                  small
                  className="pb-1.5 pl-8"
                  onToggle={(name, on) => onReact(note.id, name, on)}
                />
              ) : null}
            </div>
          ))}

          {discussion.resolvable && discussion.resolved ? (
            <div className={footer}>
              <span className="mr-auto truncate text-sm text-muted-foreground">
                {discussion.resolvedBy.length > 0 ? `Resolved by ${discussion.resolvedBy}` : "Resolved"}
              </span>
              <ThreadButton disabled={resolving} onClick={toggleResolved}>
                ↩ Reopen
              </ThreadButton>
            </div>
          ) : replying ? (
            <div className="flex flex-col gap-2 border-t border-border/70 py-3 pl-12 pr-4">
              <Textarea
                value={body}
                autoFocus
                rows={3}
                onChange={(event) => setBody(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    reply();
                  }
                  if (event.key === "Escape" && body.length === 0) setReplying(false);
                }}
                placeholder="Reply…"
                aria-label="Reply to this thread"
                className="min-h-[72px] resize-y border-border bg-background px-3 py-2 text-sm shadow-none focus-visible:ring-1"
              />
              <div className="flex items-center gap-2">
                <PrimaryButton disabled={!ready || posting} onClick={reply} title="Reply (⌘/Ctrl+Enter)">
                  {posting ? "Posting…" : "Reply"}
                </PrimaryButton>
                <GhostButton
                  onClick={() => {
                    setReplying(false);
                    setBody("");
                  }}
                >
                  Cancel
                </GhostButton>
                {discussion.resolvable ? (
                  <ThreadButton className="ml-auto" disabled={resolving} onClick={toggleResolved}>
                    <Icon path={ICONS.tick} size={15} strokeWidth={2} />
                    Resolve
                  </ThreadButton>
                ) : null}
              </div>
            </div>
          ) : (
            <div className={footer}>
              <button
                type="button"
                onClick={() => setReplying(true)}
                className="h-7 min-w-0 flex-1 rounded-md bg-background px-2.5 text-left text-sm text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-state-hover"
              >
                Reply…
              </button>
              {discussion.resolvable ? (
                <ThreadButton disabled={resolving} onClick={toggleResolved}>
                  <Icon path={ICONS.tick} size={15} strokeWidth={2} />
                  Resolve
                </ThreadButton>
              ) : null}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

/** A quiet bordered button for the thread footer: Resolve, Reopen. */
function ThreadButton({ className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-background px-2.5 text-sm text-foreground shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-state-hover disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

/** One changed file: a nested toggle whose body is the diff. */
function FileDiffRow({ file, url }: { file: DiffFile; url: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col">
      <button
        type="button"
        className="flex h-8 min-w-0 items-center gap-1.5 rounded-md px-1 text-left transition-colors hover:bg-state-hover"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
      >
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
          <ToggleCaret open={open} />
        </span>
        <Icon path={ICONS.file} size={14} className="text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-foreground" title={file.path}>
          {file.path}
        </span>
        {file.status !== "modified" ? (
          <Tag
            color={
              file.status === "added"
                ? "green"
                : file.status === "deleted"
                  ? "red"
                  : "blue"
            }
          >
            {file.status}
          </Tag>
        ) : null}
        <span className="shrink-0 font-mono text-xs text-emerald-700 [.dark_&]:text-emerald-400">
          +{file.additions}
        </span>
        <span className="shrink-0 font-mono text-xs text-red-700 [.dark_&]:text-red-400">
          −{file.deletions}
        </span>
      </button>
      {open ? (
        <div className="my-1 ml-6 overflow-hidden rounded-md border border-border/70">
          {file.patch !== null ? (
            <DiffPatch path={file.path} patch={file.patch} />
          ) : (
            <p className="px-3 py-2 text-sm text-muted-foreground">
              Too large to show here —{" "}
              <a href={`${url}/diffs`} target="_blank" rel="noreferrer" className="underline">
                open in GitLab ↗
              </a>
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The merge request's changed files, one nested toggle each. The diffs are the
 * heaviest thing GitLab sends, so they load when this tab opens, and a copy
 * from the last visit shows at once while the fresh one loads.
 */
function ChangesList({ project, iid, mr }: { project: string; iid: number; mr: MergeRequestDetail }) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  type Files = {
    files: DiffFile[];
    additions: number;
    deletions: number;
    truncated: boolean;
  };
  // Keyed by updatedAt, so a pushed commit never shows the old diff as current.
  const key = `mr-files:${project}!${iid}:${mr.updatedAt}`;
  const [data, setData] = useState<Files | null>(() => cachedRead<Files>(key));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setData(cachedRead<Files>(key));
    if (cachedRead<Files>(key) !== null) return;
    rpc.call("getMergeRequestFiles", { project, iid }).then(
      (value) => {
        if (cancelled) return;
        cachedWrite(key, value);
        setData(value);
        setError(null);
      },
      (err: unknown) => !cancelled && setError(errorText(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, project, iid, key]);

  if (error !== null) return <ErrorCallout error={error} />;
  if (data === null) {
    return (
      <div className="flex flex-col gap-2">
        {[0, 1, 2, 3, 4].map((row) => (
          <Skeleton key={row} className="h-7 w-full" />
        ))}
      </div>
    );
  }
  if (data.files.length === 0) {
    return <p className="text-sm text-muted-foreground">No changed files.</p>;
  }
  return (
    <section className="flex flex-col gap-1">
      <p className="pb-1 text-sm text-muted-foreground">
        {data.truncated
          ? `${data.files.length} of ${mr.changedFiles} files`
          : `${data.files.length} file${data.files.length === 1 ? "" : "s"}`}{" "}
        <span className="font-mono text-emerald-700 [.dark_&]:text-emerald-400">
          +{data.additions}
        </span>{" "}
        <span className="font-mono text-red-700 [.dark_&]:text-red-400">
          −{data.deletions}
        </span>
      </p>
      {data.truncated ? (
        <Callout icon="💡" className="mb-1 py-2.5">
          Only the first page of diffs is here.{" "}
          <a href={`${mr.url}/diffs`} target="_blank" rel="noreferrer" className="underline">
            Open the full diff in GitLab ↗
          </a>
        </Callout>
      ) : null}
      {data.files.map((file) => (
        <FileDiffRow key={file.path} file={file} url={mr.url} />
      ))}
    </section>
  );
}

/** A merge request's whole pipeline: status, jobs, retry/play, logs. */
function PipelineTab({
  project,
  pipeline,
  jobs,
  actions,
}: {
  project: string;
  pipeline: MergeRequestDetail["pipeline"];
  jobs: Job[];
  actions: ReturnType<typeof usePipelineActions>;
}) {
  const openPipeline = useOpenPipeline();
  if (pipeline === null && jobs.length === 0) {
    return <p className="text-sm text-muted-foreground">This merge request has no pipeline yet.</p>;
  }
  const passing = jobs.filter((job) => job.status === "success").length;
  const pipelineId = pipeline?.id ?? 0;
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {pipeline !== null ? <PipelineStatus status={pipeline.status} /> : null}
        {jobs.length > 0 ? (
          <span className="text-sm text-muted-foreground">
            {passing}/{jobs.length} passed
          </span>
        ) : null}
        <span className="flex-1" />
        {pipelineId > 0 ? (
          <GhostButton onClick={() => openPipeline(project, pipelineId)}>
            Open pipeline #{pipelineId}
            <Icon path={ICONS.chevronRight} size={14} />
          </GhostButton>
        ) : null}
      </div>
      {jobs.length === 0 ? (
        <p className="text-sm text-muted-foreground">No jobs.</p>
      ) : (
        <JobList
          project={project}
          actions={actions}
          jobs={jobs.map((job) => ({
            id: job.id,
            name: job.name,
            status: job.rawStatus,
            url: job.url,
          }))}
        />
      )}
    </section>
  );
}

/** Folds long content behind "Show more" once it passes `maxHeight` pixels. */
function Clamp({
  children,
  maxHeight = 152,
}: {
  children: React.ReactNode;
  maxHeight?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (element !== null) setOverflows(element.scrollHeight > maxHeight + 8);
  });
  return (
    <div>
      <div
        ref={ref}
        style={expanded ? undefined : { maxHeight }}
        className={cn(!expanded && "overflow-hidden")}
      >
        {children}
      </div>
      {overflows || expanded ? (
        <button
          type="button"
          className="mt-1 rounded px-1 text-sm text-muted-foreground transition-colors -ml-1 hover:bg-state-hover hover:text-foreground"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      ) : null}
    </div>
  );
}

type Tone = "ok" | "bad" | "wait" | "neutral";

/** What a merge request is waiting on, in the order a reviewer cares. */
interface ReadinessCellModel {
  tone: Tone;
  label: string;
  caption: string;
  /** Set when this cell is a status pill (merged, passed, running). The fill matches that pill. */
  color?: NotionColor;
}

interface Readiness {
  pipeline: ReadinessCellModel;
  review: ReadinessCellModel;
  discussions: ReadinessCellModel;
  conflicts: ReadinessCellModel;
  blockers: string[];
}

function readinessOf(mr: MergeRequestDetail): Readiness {
  const failedJobs = mr.jobs.filter((job) => job.status === "failure").length;
  const status = mr.pipeline?.status ?? "";
  const pipelineColorOf = mr.pipeline === null ? undefined : pipelineColor(status);
  const pipeline: Readiness["pipeline"] =
    mr.pipeline === null
      ? { tone: "neutral", label: "None", caption: "Pipeline" }
      : status === "success"
        ? { tone: "ok", label: "Passed", caption: `Pipeline · ${mr.jobs.length} jobs`, color: pipelineColorOf }
        : status === "failed"
          ? {
              tone: "bad",
              label: "Failed",
              caption: `Pipeline · ${failedJobs} of ${mr.jobs.length} jobs`,
              color: pipelineColorOf,
            }
          : isTerminalPipelineStatus(status)
            ? { tone: "neutral", label: status.replace(/_/g, " "), caption: "Pipeline", color: pipelineColorOf }
            : { tone: "wait", label: "Running", caption: "Pipeline", color: pipelineColorOf };

  // Review: the Approve button and 👍-style reactions count together, because
  // some teams approve with a reaction rather than the button.
  const verdict = reviewVerdict({
    author: mr.author,
    approvedBy: mr.approvedBy,
    reactions: mr.reactions,
    reactionApprovals: uiSettings.reactionApprovals,
  });
  const missing = mr.approvalsLeft;
  const ruleOpen = mr.approvalsRequired > 0 && missing > 0;
  const waitingOn = mr.reviewers
    .filter((name) => !verdict.approvers.some((entry) => entry.username.toLowerCase() === name.toLowerCase()))
    .join(", ");
  const review: Readiness["review"] =
    verdict.state === "rejected"
      ? {
          tone: "bad",
          label: "Changes requested",
          caption: `Review · 👎 ${verdict.rejectors.join(", ")}`,
          color: "red",
        }
      : verdict.state === "approved"
        ? {
            tone: ruleOpen ? "wait" : "ok",
            label: `${verdict.approvers.length} approved`,
            caption: ruleOpen
              ? `Review · GitLab needs ${missing} more`
              : "Review",
            color: ruleOpen ? "yellow" : "green",
          }
        : mr.state !== "opened"
          ? { tone: "neutral", label: "Not reviewed", caption: "Review" }
          : {
              tone: "wait",
              label: "Not reviewed",
              caption: waitingOn.length > 0 ? `Review · waiting for ${waitingOn}` : "Review",
              color: "yellow",
            };

  const threads = mr.discussions.filter((entry) => entry.resolvable);
  const unresolved = threads.filter((entry) => !entry.resolved).length;
  const discussions: Readiness["discussions"] =
    threads.length === 0
      ? { tone: "neutral", label: "No threads", caption: "Discussions" }
      : unresolved === 0
        ? { tone: "ok", label: "All resolved", caption: `Discussions · ${threads.length}`, color: "green" }
        : mr.state !== "opened"
          ? { tone: "neutral", label: `${unresolved} unresolved`, caption: "Discussions" }
          : { tone: "wait", label: `${unresolved} unresolved`, caption: "Discussions", color: "yellow" };

  // "can_be_merged" is the older spelling of the same state.
  const mergeable = mr.mergeStatus === "mergeable" || mr.mergeStatus === "can_be_merged";
  const conflicts: Readiness["conflicts"] = mr.state !== "opened"
    ? // The state pill's own color: merged purple, closed red, locked gray.
      { tone: "neutral", label: stateLabel(mr.state), caption: "State", color: stateColor(mr.state) }
    : mr.hasConflicts
    ? { tone: "bad", label: "Conflicts", caption: "Merge" }
    : mergeable
      ? { tone: "ok", label: "None", caption: "Conflicts" }
      : {
          tone: mr.mergeStatus.length === 0 ? "neutral" : "wait",
          label: mr.mergeStatus.length === 0 ? "Unknown" : mr.mergeStatus.replace(/_/g, " "),
          caption: "Merge status",
        };

  const blockers: string[] = [];
  if (mr.state !== "opened") return { pipeline, review, discussions, conflicts, blockers };
  if (mr.draft) blockers.push("still a draft");
  if (pipeline.tone === "bad") blockers.push("pipeline failed");
  else if (pipeline.tone === "wait") blockers.push("pipeline still running");
  if (verdict.state === "rejected") blockers.push("changes requested");
  else if (verdict.state === "pending") blockers.push("not reviewed");
  if (ruleOpen) blockers.push(`GitLab needs ${missing} more approval${missing === 1 ? "" : "s"}`);
  if (discussions.tone === "wait") blockers.push(`${unresolved} thread${unresolved === 1 ? "" : "s"} open`);
  if (conflicts.tone === "bad") blockers.push("has conflicts");
  else if (conflicts.tone === "wait") blockers.push(`merge status: ${conflicts.label}`);
  return { pipeline, review, discussions, conflicts, blockers };
}

function ReadinessCell({
  tone,
  caption,
  label,
  onClick,
  color,
}: {
  tone: Tone;
  caption: string;
  label: string;
  onClick: () => void;
  color?: NotionColor;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(color !== undefined ? pillSurface(color) : readinessSurface(tone), "flex min-w-0 flex-col gap-0.5 px-3 py-2.5 text-left")}
    >
      <span className="truncate text-xs text-muted-foreground">{caption}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-foreground">
        <StatusIcon tone={tone} className={color !== undefined ? pillIcon(color) : undefined} />
        <span className="truncate first-letter:uppercase">{label}</span>
      </span>
    </button>
  );
}

/** The failing job and the end of its log, on the page where people look. */
function BlockerCard({
  project,
  job,
  actions,
}: {
  project: string;
  job: Job;
  actions: ReturnType<typeof usePipelineActions>;
}) {
  const busy = actions.busy === `job-${job.id}`;
  return (
    <div className="overflow-hidden rounded-[10px] shadow-[inset_0_0_0_1px_rgba(239,68,68,0.4)]">
      <div className="flex min-h-9 items-center gap-2 bg-red-500/[0.07] px-3 py-1.5">
        <PipelineStatus status={job.rawStatus} />
        <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold" title={job.name}>
          {job.name}
        </span>
        {job.id > 0 && jobActions(job.rawStatus).retry ? (
          <ChipButton disabled={busy} onClick={() => actions.jobAction(job.id, "retry")}>
            Retry
          </ChipButton>
        ) : null}
        {job.url.length > 0 ? (
          <a
            href={job.url}
            target="_blank"
            rel="noreferrer"
            className="text-sm text-muted-foreground hover:text-foreground"
          >
            GitLab ↗
          </a>
        ) : null}
      </div>
      {job.id > 0 ? (
        <div className="-ml-7 pr-3">
          <JobLog project={project} jobId={job.id} lines={14} />
        </div>
      ) : null}
    </div>
  );
}

function ApprovalBadge({ via }: { via: "approval" | "reaction" | null }) {
  return via !== null ? (
    <span className="inline-flex items-center gap-1 text-xs text-emerald-700 [.dark_&]:text-emerald-400">
      {via === "reaction" ? <span aria-hidden="true">👍</span> : <Icon path={ICONS.tick} size={13} strokeWidth={2.2} />}
      Approved
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-xs text-amber-700 [.dark_&]:text-amber-400">
      <Icon path={ICONS.circleClock} size={13} strokeWidth={2} />
      Pending
    </span>
  );
}

/**
 * Who has reviewed, right under the title: formal approvals, thumbs-up
 * approvals, and anyone who objected, plus reviewers still to answer.
 */
/**
 * GitLab's reaction bar in Notion's shape: pills with a count, yours in blue,
 * names on hover, and a picker for any other emoji. `fixed` keeps 👍 and 👎
 * on the bar even at zero (the merge request); a comment shows only what is
 * in use plus the picker.
 */
function ReactionBar({
  reactions,
  fixed,
  small = false,
  onToggle,
  className,
}: {
  reactions: readonly Reaction[];
  fixed: boolean;
  small?: boolean;
  onToggle: (name: string, on: boolean) => void;
  className?: string;
}) {
  const viewer = useViewer();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const entries = barEntries(reactions, viewer, fixed);
  const pill = small ? "h-6 px-[7px] text-[13px]" : "h-7 px-[9px] text-sm";
  const names = (users: string[], mine: boolean) => {
    const others = users.filter((name) => name.toLowerCase() !== viewer?.toLowerCase());
    const shown = others.slice(0, 6);
    const extra = others.length - shown.length;
    return [...shown, ...(extra > 0 ? [`${extra} more`] : []), ...(mine ? ["you"] : [])].join(", ");
  };
  return (
    <div className={cn("flex flex-wrap items-center gap-1.5", className)} role="group" aria-label="Reactions">
      {entries.map((entry) => (
        <button
          key={entry.name}
          type="button"
          aria-pressed={entry.mine}
          disabled={viewer === null}
          title={entry.users.length > 0 ? `${names(entry.users, entry.mine)} · :${entry.name}:` : `React with :${entry.name}:`}
          onClick={() => onToggle(entry.name, !entry.mine)}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full transition-colors disabled:opacity-60",
            pill,
            entry.mine
              ? "bg-[rgba(35,131,226,.1)] text-[rgb(35,131,226)] shadow-[inset_0_0_0_1px_rgba(35,131,226,.55)] hover:bg-[rgba(35,131,226,.16)]"
              : "shadow-[inset_0_0_0_1px_var(--border)] hover:bg-state-hover",
            entry.users.length === 0 && "text-muted-foreground/60",
          )}
        >
          <span aria-hidden="true" className={cn(entry.users.length === 0 && "opacity-55 grayscale")}>{glyphFor(entry.name)}</span>
          <span className="tabular-nums">{entry.users.length}</span>
        </button>
      ))}
      <DropdownMenu open={open} onOpenChange={(next) => { setOpen(next); if (!next) setQuery(""); }}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Add reaction"
            title="Add reaction"
            disabled={viewer === null}
            className={cn(
              "inline-flex items-center justify-center rounded-full text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-state-hover hover:text-foreground disabled:opacity-60",
              small ? "size-6" : "size-7",
            )}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
              <circle cx="8" cy="8" r="6.5" />
              <path d="M5.5 9.5c.6 1 1.4 1.5 2.5 1.5s1.9-.5 2.5-1.5" strokeLinecap="round" />
              <circle cx="5.8" cy="6.4" r=".6" fill="currentColor" stroke="none" />
              <circle cx="10.2" cy="6.4" r=".6" fill="currentColor" stroke="none" />
            </svg>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-[290px] p-2" onKeyDown={(event) => event.stopPropagation()}>
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") {
                const first = searchEmoji(query)[0];
                if (first !== undefined) {
                  onToggle(first.name, !entries.some((entry) => entry.name === first.name && entry.mine));
                  setOpen(false);
                }
              }
            }}
            placeholder="Search emoji…"
            aria-label="Search emoji"
            className="mb-1.5 h-7 w-full rounded bg-foreground/[0.04] px-2 text-sm shadow-[inset_0_0_0_1px_var(--border)] outline-none placeholder:text-muted-foreground focus:shadow-[inset_0_0_0_1px_rgba(35,131,226,.57),0_0_0_2px_rgba(35,131,226,.35)]"
          />
          <div className="px-1 pb-1 text-xs font-medium text-muted-foreground">{query === "" ? "Frequently used" : "Results"}</div>
          <div className="grid grid-cols-8 gap-0.5">
            {searchEmoji(query).map((choice) => {
              const mine = entries.some((entry) => entry.name === choice.name && entry.mine);
              return (
                <button
                  key={choice.name}
                  type="button"
                  title={`:${choice.name}:`}
                  aria-label={choice.name}
                  onClick={() => {
                    onToggle(choice.name, !mine);
                    setOpen(false);
                  }}
                  className={cn("h-8 rounded text-[19px] transition-colors hover:bg-state-hover", mine && "bg-[rgba(35,131,226,.1)]")}
                >
                  {choice.glyph}
                </button>
              );
            })}
          </div>
          {searchEmoji(query).length === 0 ? <p className="px-1 py-2 text-sm text-muted-foreground">No emoji match “{query}”.</p> : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function ReviewLine({
  mr,
  onReact,
}: {
  mr: MergeRequestDetail;
  onReact: (name: string, on: boolean) => void;
}) {
  const verdict = reviewVerdict({
    author: mr.author,
    approvedBy: mr.approvedBy,
    reactions: mr.reactions,
    reactionApprovals: uiSettings.reactionApprovals,
  });
  const answered = new Set(
    [...verdict.approvers.map((entry) => entry.username), ...verdict.rejectors].map(
      (name) => name.toLowerCase(),
    ),
  );
  const pending = mr.reviewers.filter((name) => !answered.has(name.toLowerCase()));
  const chip = (username: string, mark: string, title: string, tone: string) => (
    <span
      key={`${username}-${mark}`}
      title={title}
      className="inline-flex h-7 items-center gap-1.5 rounded-full pl-1 pr-2.5 text-sm shadow-[inset_0_0_0_1px_var(--border)]"
    >
      <Avatar username={username} size={20} />
      <span className="max-w-[160px] truncate">{username}</span>
      {mark === "✓" ? (
        <Icon path={ICONS.tick} size={14} strokeWidth={2.2} className={tone} />
      ) : mark === "◐" ? (
        <Icon path={ICONS.circleClock} size={14} strokeWidth={2} className={tone} />
      ) : (
        <span aria-hidden="true">{mark}</span>
      )}
    </span>
  );
  const nobody =
    verdict.approvers.length === 0 && verdict.rejectors.length === 0 && pending.length === 0;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 pb-3">
      <span className="text-sm text-muted-foreground">Review</span>
      {verdict.approvers.map((entry) =>
        chip(
          entry.username,
          entry.via === "reaction" ? "👍" : "✓",
          entry.via === "reaction" ? "Approved with a 👍 reaction" : "Approved",
          "text-emerald-700 [.dark_&]:text-emerald-400",
        ),
      )}
      {verdict.rejectors.map((username) =>
        chip(username, "👎", "Reacted with 👎", "text-red-700 [.dark_&]:text-red-400"),
      )}
      {pending.map((username) =>
        chip(username, "◐", "Review requested, no answer yet", "text-amber-700 [.dark_&]:text-amber-400"),
      )}
      {nobody ? (
        <span className="text-sm text-muted-foreground">No reviewers assigned yet</span>
      ) : null}
      <span className="flex-1" />
      <ReactionBar reactions={mr.reactions} fixed small onToggle={onReact} />
    </div>
  );
}

function RailSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <h4 className="px-1.5 text-xs font-normal text-muted-foreground">{title}</h4>
      {children}
    </div>
  );
}

/**
 * Confirms a merge. The page's own readiness is shown first; whatever
 * is still open has to be acknowledged, because GitLab will only refuse what
 * it enforces (a required pipeline, a required approval) and not a review that
 * has not happened yet. The merge is pinned to the commit shown here.
 */
/** Blockers that need a fix (red) apart from things to wait for or check (amber). */
function blockerTone(entry: string): "bad" | "warn" {
  return /failed|conflict/.test(entry) ? "bad" : "warn";
}

function blockerIcon(entry: string): string {
  if (/pipeline/.test(entry)) return "❌";
  if (/conflict/.test(entry)) return "⚠️";
  if (/thread/.test(entry)) return "💬";
  if (/review|approv/.test(entry)) return "👀";
  return "⏳";
}

function blockerHint(entry: string, targetBranch: string): string {
  if (/pipeline failed/.test(entry)) return "Open the pipeline to see the failed job.";
  if (/conflict/.test(entry)) return `Rebase the branch onto ${targetBranch} first.`;
  if (/thread/.test(entry)) return "Reply to them or resolve them.";
  if (/not reviewed/.test(entry)) return "Ask someone to review or approve it.";
  if (/draft/.test(entry)) return "Mark it ready for review first.";
  if (/approval/.test(entry)) return "GitLab needs more approvals before it merges.";
  return "";
}

function MergeDialog({
  project,
  iid,
  mr,
  blockers,
  pipelineRunning,
  open,
  onOpenChange,
  onMerged,
}: {
  project: string;
  iid: number;
  mr: MergeRequestDetail;
  blockers: string[];
  pipelineRunning: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMerged: () => void;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [squash, setSquash] = useState(mr.squash);
  const [removeBranch, setRemoveBranch] = useState(mr.removeSourceBranch);
  const [whenGreen, setWhenGreen] = useState(pipelineRunning);
  const [acknowledged, setAcknowledged] = useState(false);
  const [merging, setMerging] = useState(false);
  useEffect(() => {
    if (!open) return;
    setSquash(mr.squash);
    setRemoveBranch(mr.removeSourceBranch);
    setWhenGreen(pipelineRunning);
    setAcknowledged(false);
  }, [open, mr.squash, mr.removeSourceBranch, pipelineRunning]);

  // GitLab still working out mergeability is not a reason to stop; a pipeline
  // that will gate the merge is covered by "merge when the pipeline succeeds".
  const open_ = blockers.filter(
    (entry) =>
      !entry.startsWith("merge status: checking") &&
      !(whenGreen && pipelineRunning && entry === "pipeline still running"),
  );
  const needsAcknowledgement = open_.length > 0;
  const canConfirm = !merging && (!needsAcknowledgement || acknowledged);

  const confirm = () => {
    if (!canConfirm) return;
    setMerging(true);
    rpc
      .call("mergeMergeRequest", {
        project,
        iid,
        sha: mr.headSha,
        squash,
        removeSourceBranch: removeBranch,
        whenPipelineSucceeds: whenGreen && pipelineRunning,
      })
      .then((result) => {
        toast.success(
          result.scheduled
            ? `!${iid} will merge when the pipeline succeeds`
            : `!${iid} merged into ${mr.targetBranch}`,
        );
        onOpenChange(false);
        onMerged();
      })
      .catch((error: unknown) => toast.error(errorText(error)))
      .finally(() => setMerging(false));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_SHELL}>
        <DialogHeader className={DIALOG_HEAD}>
          <DialogIcon tone={needsAcknowledgement ? "bad" : "info"}>🔀</DialogIcon>
          <div className="min-w-0">
            <DialogTitle className={DIALOG_TITLE}>Merge !{iid} into {mr.targetBranch}?</DialogTitle>
            <DialogDescription className={DIALOG_LEAD}>{mr.title}</DialogDescription>
          </div>
        </DialogHeader>
        <div className={DIALOG_BODY}>
          {needsAcknowledgement
            ? open_.filter((entry) => !entry.startsWith("merge status:")).map((entry) => (
                <DialogCallout
                  key={entry}
                  tone={blockerTone(entry)}
                  icon={blockerIcon(entry)}
                  title={entry}
                  detail={blockerHint(entry, mr.targetBranch)}
                />
              ))
            : null}
          <div className="flex flex-col gap-1 px-1 pt-1 text-sm text-muted-foreground">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="w-10 shrink-0">From</span>
              <span className="min-w-0 truncate"><CopyText value={mr.sourceBranch} /></span>
            </span>
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="w-10 shrink-0">Into</span>
              <span className="min-w-0 truncate"><CopyText value={mr.targetBranch} /></span>
              <span className="shrink-0">at</span>
              <CopyText value={mr.headSha} variant="plain" className="shrink-0 text-foreground">{mr.headSha.slice(0, 8)}</CopyText>
            </span>
          </div>
          <div className={DIALOG_LIST}>
            {pipelineRunning ? (
              <DialogCheck
                checked={whenGreen}
                onChange={setWhenGreen}
                label="Merge when the pipeline succeeds"
                hint="GitLab merges it for you once the running pipeline passes."
              />
            ) : null}
            <DialogCheck checked={squash} onChange={setSquash} label="Squash commits" />
            <DialogCheck checked={removeBranch} onChange={setRemoveBranch} label="Delete the source branch" />
            {needsAcknowledgement ? (
              <DialogCheck
                checked={acknowledged}
                onChange={setAcknowledged}
                label="Merge anyway"
                hint="I know it is blocked and want to merge"
              />
            ) : null}
          </div>
        </div>
        <DialogFooter className={DIALOG_FOOTER}>
          <SecondaryButton onClick={() => onOpenChange(false)}>Cancel</SecondaryButton>
          {needsAcknowledgement ? (
            <DangerButton disabled={!canConfirm} onClick={confirm}>
              {merging ? "Merging…" : "Merge anyway"}
            </DangerButton>
          ) : (
            <PrimaryButton disabled={!canConfirm} onClick={confirm}>
              {merging ? "Merging…" : whenGreen && pipelineRunning ? "Merge when green" : "Merge"}
            </PrimaryButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type MrTab = "overview" | "commits" | "changes" | "pipeline" | "discussion";
// ---------------------------------------------------------------------------
// Promotion: which of a merge request's commits are already on another branch
// (stage-1 by default, remembered per project), and cherry-picking the rest.
// ---------------------------------------------------------------------------

interface PromotionCommitView {
  sha: string;
  title: string;
  status: "promoted" | "missing" | "unknown";
  basis: "sha" | "cherry-pick" | "patch" | null;
  targetSha: string | null;
  note: string;
  body: string;
  author: string;
  createdAt: string;
}

interface PromotionView {
  target: string;
  targetExists: boolean;
  checkedAt: string;
  complete: boolean;
  commits: PromotionCommitView[];
}


function usePromotion(project: string, iid: number, headSha: string) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const { promotionBranch } = useUiSettings();
  const targetKey = `gitlab-ui:promotion-target:${project}`;
  const [picked, setPicked] = useState(() => readStored(targetKey));
  // A branch picked on the Commits tab wins; otherwise the settings default.
  // Empty means nobody asked for the check, so nothing is fetched.
  const target = picked ?? promotionBranch;
  const setTargetState = setPicked;
  const cacheKey = `promotion:${project}!${iid}:${target}:${headSha}`;
  const [data, setData] = useState<PromotionView | null>(() => cachedRead<PromotionView>(cacheKey));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the newest request may update the view or end the spinner; an older
  // one (a branch switch, the head SHA arriving) is ignored when it lands.
  const latest = useRef(0);
  const load = useCallback(() => {
    if (target === "" || headSha === "") return;
    const id = ++latest.current;
    setLoading(true);
    rpc
      .call("getMergeRequestPromotion", { project, iid, target })
      .then(
        (result) => {
          if (id !== latest.current) return;
          cachedWrite(cacheKey, result);
          setData(result);
          setError(null);
        },
        (err: unknown) => {
          if (id === latest.current) setError(errorText(err));
        },
      )
      .finally(() => {
        if (id === latest.current) setLoading(false);
      });
  }, [rpc, project, iid, target, cacheKey, headSha]);
  useEffect(() => {
    setData(cachedRead<PromotionView>(cacheKey));
    load();
  }, [load, cacheKey]);
  const setTarget = useCallback(
    (next: string) => {
      writeStored(targetKey, next);
      setTargetState(next);
    },
    [targetKey],
  );
  return { target, setTarget, data, loading, error, reload: load };
}

type PromotionState = ReturnType<typeof usePromotion>;

const PROMOTION_LABEL: Record<PromotionCommitView["status"], { text: string; className: string; icon: string }> = {
  promoted: { text: "Picked", icon: ICONS.circleCheck, className: "bg-emerald-600/15 text-emerald-800 [.dark_&]:bg-emerald-400/20 [.dark_&]:text-emerald-200" },
  missing: { text: "Not picked", icon: ICONS.circleClock, className: "bg-amber-500/20 text-amber-900 [.dark_&]:bg-amber-400/20 [.dark_&]:text-amber-200" },
  unknown: { text: "Unclear", icon: ICONS.circleDot, className: "bg-foreground/[0.07] text-foreground/80" },
};

function Spinner() {
  return (
    <svg className="size-3.5 animate-spin motion-reduce:animate-none" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="2" />
      <path d="M14 8a6 6 0 0 0-6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** The fifth readiness tile: how much of the merge request is on the target. */
function PromotionCell({ promo, onClick }: { promo: PromotionState; onClick: () => void }) {
  const data = promo.data;
  const commits = data?.commits ?? [];
  const promoted = commits.filter((c) => c.status === "promoted").length;
  const missing = commits.filter((c) => c.status === "missing").length;
  let value: string;
  let tone: "ok" | "bad" | "wait" | "neutral";
  if (promo.error !== null && data === null) { value = "Error"; tone = "bad"; }
  else if (data === null) { value = "Checking…"; tone = "neutral"; }
  else if (!data.targetExists) { value = "No such branch"; tone = "neutral"; }
  else if (commits.length === 0) { value = "No commits"; tone = "neutral"; }
  else {
    value = `${promoted} of ${commits.length}`;
    tone = promoted === commits.length ? "ok" : missing > 0 ? "wait" : "neutral";
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title={promo.error ?? undefined}
      className={cn(readinessSurface(tone), "flex min-w-0 flex-col gap-0.5 px-3 py-2.5 text-left")}
    >
      <span className="truncate text-xs text-muted-foreground">Cherry-picked to {promo.target}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-foreground">
        <StatusIcon tone={tone} />
        <span className="truncate">{value}</span>
      </span>
    </button>
  );
}

function BranchTargetPicker({
  project,
  value,
  onChange,
}: {
  project: string;
  value: string;
  onChange: (next: string) => void;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [branches, setBranches] = useState<string[] | null>(null);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open || branches !== null) return;
        rpc.call("listBranches", { project, limit: 100 }).then(
          (result) => setBranches(result.branches.map((entry) => entry.name)),
          () => setBranches([]),
        );
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 items-center gap-1 rounded-full bg-[rgba(35,131,226,.08)] px-2.5 font-mono text-[13px] text-[rgb(35,131,226)] transition-colors hover:bg-[rgba(35,131,226,.14)] data-[state=open]:bg-[rgba(35,131,226,.14)]"
        >
          {value}
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        </button>
      </DropdownMenuTrigger>
      <SearchableMenuContent title="Branches" placeholder="Find a branch…">
        {(query) => {
          if (branches === null) return <div className="px-3 py-2 text-sm text-muted-foreground">Loading…</div>;
          const shown = branches.filter((name) => matchesQuery(name, query));
          if (shown.length === 0) return <NoMatches query={query} />;
          return shown.map((name) => (
            <DropdownMenuItem key={name} className="font-mono text-[13px]" onSelect={() => onChange(name)}>
              {name}
              {name === value ? <span className="ml-auto pl-2 font-sans text-xs">✓</span> : null}
            </DropdownMenuItem>
          ));
        }}
      </SearchableMenuContent>
    </DropdownMenu>
  );
}

/** The async clipboard API, else the old selection copy (sandboxed frames). */
async function copyToClipboard(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const field = document.createElement("textarea");
    field.value = value;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    document.body.appendChild(field);
    field.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    field.remove();
    return ok;
  }
}

/**
 * A branch, ref or SHA that copies itself on click and says so. `tag` draws it
 * like the gray inline-code tags; `plain` keeps the surrounding text style.
 */
function CopyText({
  value,
  children,
  variant = "tag",
  className,
}: {
  value: string;
  children?: React.ReactNode;
  variant?: "tag" | "plain";
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title={`${value} · click to copy`}
      className={cn(
        "relative inline-flex min-w-0 max-w-full items-center whitespace-nowrap font-mono text-[13px] transition-colors",
        variant === "tag"
          ? "h-5 rounded bg-foreground/[0.06] px-1.5 text-foreground/90 hover:bg-foreground/[0.11]"
          : "-mx-[3px] rounded-[3px] px-[3px] hover:bg-state-hover hover:text-foreground",
        className,
      )}
      onClick={(event) => {
        event.stopPropagation();
        copyToClipboard(value).then((ok) => {
          if (!ok) {
            toast.error("Could not copy");
            return;
          }
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      <span className="truncate">{children ?? value}</span>
      {copied ? (
        <span className="pointer-events-none absolute bottom-[calc(100%+6px)] left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded bg-[rgb(15,15,15)] px-[7px] py-[5px] font-sans text-[12px] font-medium leading-none text-white">
          Copied
        </span>
      ) : null}
    </button>
  );
}

function CopySha({ sha }: { sha: string }) {
  return (
    <CopyText value={sha} variant="plain" className="mr-1 text-[12px] text-muted-foreground">
      {sha.slice(0, 8)}
    </CopyText>
  );
}

function CommitsTab({
  project,
  iid,
  promo,
}: {
  project: string;
  iid: number;
  promo: PromotionState;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const navigate = useBbNavigate();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<Set<string>>(new Set());
  // A button that appears under the pointer is not clickable for a moment, so
  // a double click on "select" cannot start a cherry-pick.
  const [armedAt, setArmedAt] = useState(0);
  const [, forceTick] = useState(0);
  const [confirm, setConfirm] = useState<string[] | null>(null);
  const [starting, setStarting] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  const data = promo.data;
  const commits = data?.commits ?? [];
  const missing = commits.filter((c) => c.status === "missing");
  const picked = commits.filter((c) => c.status === "promoted").length;
  useEffect(() => setSelected(new Set()), [promo.target]);
  const armed = Date.now() - armedAt >= 600;
  useEffect(() => {
    if (armed) return;
    const timer = setTimeout(() => forceTick((n) => n + 1), 600 - (Date.now() - armedAt));
    return () => clearTimeout(timer);
  }, [armed, armedAt]);

  const toggleIn = (set: Set<string>, sha: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(sha);
    else next.delete(sha);
    return next;
  };
  const select = (sha: string, on: boolean) => {
    if (selected.size === 0) setArmedAt(Date.now());
    setSelected((prev) => toggleIn(prev, sha, on));
  };
  // Keep the merge request's order (oldest first) whatever was clicked first.
  const ordered = (shas: Iterable<string>) => {
    const set = new Set(shas);
    return commits.filter((c) => set.has(c.sha)).map((c) => c.sha);
  };
  const startPick = (shas: string[]) => {
    setStarting(true);
    rpc
      .call("startCherryPick", { project, iid, target: promo.target, shas })
      .then((result) => {
        setConfirm(null);
        setSelected(new Set());
        navigate.toThread(result.threadId);
      })
      .catch((err: unknown) => toast.error(errorText(err)))
      .finally(() => setStarting(false));
  };
  const askAgent = (shas: string[]) => {
    setAsking(shas.join(","));
    rpc
      .call("startCommitReview", { project, iid, shas: ordered(shas) })
      .then((result) => navigate.toThread(result.threadId))
      .catch((err: unknown) => toast.error(errorText(err)))
      .finally(() => setAsking(null));
  };

  const hoverButton =
    "inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded px-2 text-[13px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:opacity-50";

  return (
    <div className="flex flex-col">
      <div className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
        <span>Target:</span>
        <BranchTargetPicker
          project={project}
          value={promo.target === "" ? "choose a branch" : promo.target}
          onChange={promo.setTarget}
        />
        {data !== null && data.targetExists && commits.length > 0 ? (
          <span>
            {picked} of {commits.length} picked
          </span>
        ) : null}
        {promo.loading ? (
          <span className="inline-flex items-center gap-1.5">
            <Spinner />
            checking…
          </span>
        ) : data !== null ? (
          <span title={formatDateTime(data.checkedAt)}>· checked {relativeTime(data.checkedAt)}</span>
        ) : null}
        <span className="flex-1" />
        {missing.length > 0 && selected.size === 0 ? (
          <button
            type="button"
            className="h-7 rounded px-2 transition-colors hover:bg-state-hover hover:text-foreground"
            onClick={() => {
              setArmedAt(Date.now());
              setSelected(new Set(missing.map((c) => c.sha)));
            }}
          >
            Select not picked ({missing.length})
          </button>
        ) : null}
      </div>

      {promo.target === "" ? (
        <p className="py-3 text-sm text-muted-foreground">
          Pick a branch above to see which of these commits were cherry-picked to it. A default can be set in the plugin settings.
        </p>
      ) : promo.error !== null && data === null ? (
        <ErrorCallout error={promo.error} />
      ) : data === null ? (
        <div className="flex flex-col gap-2 py-2">
          {[0, 1, 2].map((row) => <Skeleton key={row} className="h-10 w-full" />)}
        </div>
      ) : !data.targetExists ? (
        <p className="py-3 text-sm text-muted-foreground">
          There is no <span className="font-mono">{data.target}</span> branch in this project. Pick another one.
        </p>
      ) : (
        <div aria-busy={promo.loading} className={cn("flex flex-col transition-opacity", promo.loading && "opacity-60")}>
          {commits.map((commit) => {
            const label = PROMOTION_LABEL[commit.status];
            const expanded = open.has(commit.sha);
            const done = commit.status === "promoted";
            return (
              <div key={commit.sha}>
                <div className="group/row flex items-start gap-2.5 rounded px-1.5 py-2 transition-colors hover:bg-state-hover">
                  <span className="flex h-5 w-4 shrink-0 items-center justify-center">
                    {!done ? (
                      <input
                        type="checkbox"
                        aria-label={`Select ${commit.sha.slice(0, 8)}`}
                        checked={selected.has(commit.sha)}
                        onChange={(event) => select(commit.sha, event.target.checked)}
                        className={cn(
                          "size-3.5 cursor-pointer accent-[rgb(35,131,226)] transition-opacity focus-visible:opacity-100",
                          selected.size > 0 || selected.has(commit.sha) ? "opacity-100" : "opacity-0 group-hover/row:opacity-100",
                        )}
                      />
                    ) : null}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className={cn("truncate text-sm font-semibold", done ? "text-muted-foreground" : "text-foreground")}>
                      <CopySha sha={commit.sha} />
                      {commit.title}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">{commit.note}</div>
                  </div>
                  <span className="flex shrink-0 items-center gap-0.5">
                    <span className="flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100">
                      {!done ? (
                        <button type="button" className={hoverButton} onClick={() => setConfirm([commit.sha])}>
                          🍒 Cherry-pick
                        </button>
                      ) : null}
                      {commit.status === "unknown" ? (
                        <button type="button" disabled={promo.loading} className={hoverButton} onClick={promo.reload}>
                          {promo.loading ? <Spinner /> : "🔄"} Recheck
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={asking !== null}
                        className={hoverButton}
                        title="Explain and review this commit in a new agent thread"
                        onClick={() => askAgent([commit.sha])}
                      >
                        {asking === commit.sha ? <Spinner /> : "⚡"} Agent
                      </button>
                    </span>
                    <span className={cn("ml-1 inline-flex h-5 items-center whitespace-nowrap rounded px-1.5 text-xs", label.className)}>
                      <Icon path={label.icon} size={12} strokeWidth={2} className="mr-1" />
                      {label.text}
                    </span>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      aria-label={expanded ? "Hide details" : "Show details"}
                      className="ml-1 grid size-6 place-items-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                      onClick={() => setOpen((prev) => toggleIn(prev, commit.sha, !prev.has(commit.sha)))}
                    >
                      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={cn("transition-transform", expanded && "rotate-90")}>
                        <path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                      </svg>
                    </button>
                  </span>
                </div>
                {expanded ? (
                  <div className="mb-1 ml-8 mr-2 flex flex-col gap-2 pb-2 text-sm">
                    <div className="text-xs text-muted-foreground">
                      {commit.author}
                      {commit.createdAt !== "" ? ` · ${relativeTime(commit.createdAt)}` : ""}
                    </div>
                    {commit.body !== "" ? (
                      <div className="whitespace-pre-wrap break-words text-foreground/90">{commit.body}</div>
                    ) : (
                      <div className="text-muted-foreground">
                        No description in the commit message.{" "}
                        <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => askAgent([commit.sha])}>
                          Ask an agent for a TL;DR
                        </button>
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
          {!data.complete ? (
            <p className="pt-2 text-xs text-muted-foreground">Showing the first 500 commits.</p>
          ) : null}
        </div>
      )}

      {selected.size > 0 ? (
        <div className="sticky bottom-4 mt-4 flex items-center gap-2.5 rounded-lg bg-background py-2 pl-3.5 pr-2 text-sm shadow-[0_0_0_1px_rgba(15,15,15,.05),0_3px_6px_rgba(15,15,15,.1),0_9px_24px_rgba(15,15,15,.2)]">
          <span className="font-medium text-[rgb(35,131,226)]">{selected.size} selected</span>
          <button type="button" className="h-7 rounded px-2 text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground" onClick={() => setSelected(new Set())}>
            Clear
          </button>
          <span className="flex-1" />
          <button type="button" disabled={asking !== null} className={hoverButton} onClick={() => askAgent([...selected])}>
            ⚡ Ask agent
          </button>
          <button
            type="button"
            disabled={!armed}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[rgb(35,131,226)] px-3 text-sm font-medium text-white transition-colors hover:bg-[rgb(0,117,211)] disabled:opacity-40"
            onClick={() => setConfirm(ordered(selected))}
          >
            🍒 Cherry-pick to <span className="font-mono text-[13px]">{promo.target}</span>…
          </button>
        </div>
      ) : null}

      <Dialog open={confirm !== null} onOpenChange={(open) => !open && !starting && setConfirm(null)}>
        <DialogContent
          className={DIALOG_SHELL}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).querySelector<HTMLElement>("[data-cancel]")?.focus();
          }}
        >
          <DialogHeader className={DIALOG_HEAD}>
            <DialogIcon>🍒</DialogIcon>
            <div className="min-w-0">
              <DialogTitle className={DIALOG_TITLE}>
                Cherry-pick {confirm?.length ?? 0} commit{confirm?.length === 1 ? "" : "s"} to {promo.target}?
              </DialogTitle>
              <DialogDescription className={DIALOG_LEAD}>
                An agent opens a merge request with <span className="font-mono">cherry-pick -x</span>.
              </DialogDescription>
            </div>
          </DialogHeader>
          <div className={DIALOG_BODY}>
            <div className={cn(DIALOG_LIST, "max-h-52 overflow-auto")}>
              {commits
                .filter((c) => confirm?.includes(c.sha))
                .map((c) => (
                  <div key={c.sha} className="flex min-w-0 items-center gap-2.5 px-3 py-1.5 text-sm">
                    <span className="shrink-0 font-mono text-[13px] text-muted-foreground">{c.sha.slice(0, 8)}</span>
                    <span className="min-w-0 truncate">{c.title}</span>
                  </div>
                ))}
            </div>
            <DialogCallout
              tone="info"
              icon="ℹ️"
              title="If it conflicts, the agent stops"
              detail="It asks you before changing anything."
            />
            {(() => {
              const similar = commits.filter(
                (c) => confirm?.includes(c.sha) && c.status === "unknown" && c.targetSha !== null,
              ).length;
              return similar > 0 ? (
                <DialogCallout
                  tone="warn"
                  icon="⚠️"
                  title={`${similar} ${similar === 1 ? "commit looks" : "commits look"} similar on ${promo.target}`}
                  detail="Same title, different diff. Check it first."
                />
              ) : null;
            })()}
          </div>
          <DialogFooter className={DIALOG_FOOTER}>
            <SecondaryButton data-cancel="" disabled={starting} onClick={() => setConfirm(null)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton disabled={starting} onClick={() => confirm !== null && startPick(confirm)}>
              {starting ? "Starting…" : "Start cherry-pick"}
            </PrimaryButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Approve (pinned to the commit on screen) or take the approval back. Shown
 * to everyone but the author, who cannot approve their own request; GitLab
 * has the last word on who may approve.
 */
function ApproveButton({
  project,
  iid,
  mr,
  onChanged,
  primary = false,
}: {
  project: string;
  iid: number;
  mr: MergeRequestDetail;
  onChanged: () => void;
  /** Blue when this MR is waiting on the viewer and they have not approved yet. */
  primary?: boolean;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const viewer = useViewer();
  const [busy, setBusy] = useState(false);
  if (viewer === null || mr.state !== "opened") return null;
  const me = viewer.toLowerCase();
  if (mr.author.toLowerCase() === me) return null;
  const approved = mr.approvedBy.some((name) => name.toLowerCase() === me);
  const change = () => {
    setBusy(true);
    rpc
      .call("setMergeRequestApproval", { project, iid, approved: !approved, sha: mr.headSha })
      .then(() => {
        toast.success(approved ? "Approval taken back" : `Approved !${iid}`);
        onChanged();
      })
      .catch((err: unknown) => toast.error(errorText(err)))
      .finally(() => setBusy(false));
  };
  const title = approved
    ? "You approved this merge request. Click to take it back."
    : `Approve the commit ${mr.headSha.slice(0, 8)} you are looking at`;
  const mark = busy ? <Spinner /> : approved ? <span aria-hidden="true">↩</span> : <Icon path={ICONS.tick} size={15} strokeWidth={2} />;
  if (primary && !approved) {
    return (
      <PrimaryButton disabled={busy} onClick={change} title={title}>
        {mark}
        Approve
      </PrimaryButton>
    );
  }
  return (
    <SecondaryButton
      disabled={busy}
      onClick={change}
      title={title}
      className={approved ? "text-muted-foreground" : undefined}
    >
      {mark}
      {approved ? "Unapprove" : "Approve"}
    </SecondaryButton>
  );
}

/** Merge is red when GitLab will refuse it; hovering says why. */
function MergeButton({
  mr,
  readiness,
  onMerge,
  onShow,
  demoted = false,
}: {
  mr: MergeRequestDetail;
  readiness: Readiness;
  onMerge: () => void;
  onShow: (tab: MrTab) => void;
  /** Approve already owns the blue slot. */
  demoted?: boolean;
}) {
  const allowance = mergeAllowance(mr);
  const reasons: Array<{ emoji: string; title: string; hint: string; tab: MrTab }> = [];
  if (readiness.pipeline.tone === "bad") reasons.push({ emoji: "❌", title: "Pipeline failed", hint: "Open the pipeline", tab: "pipeline" });
  if (readiness.conflicts.tone === "bad") reasons.push({ emoji: "⚠️", title: "Merge conflicts", hint: `Rebase onto ${mr.targetBranch}`, tab: "changes" });
  if (readiness.discussions.tone === "wait") reasons.push({ emoji: "💬", title: readiness.discussions.label, hint: "Reply to or resolve them", tab: "discussion" });
  const red = reasons.length > 0;
  const label = red || readiness.blockers.length > 0 ? "Merge…" : "Merge";
  const shared = {
    disabled: !allowance.allowed,
    title: allowance.allowed ? undefined : allowance.reason ?? undefined,
    onClick: onMerge,
  };
  return (
    <span className="group/merge relative inline-flex">
      {demoted && red ? (
        <DangerButton quiet {...shared}>{label}</DangerButton>
      ) : demoted ? (
        <SecondaryButton {...shared}>{label}</SecondaryButton>
      ) : red ? (
        <DangerButton {...shared}>{label}</DangerButton>
      ) : (
        <PrimaryButton {...shared}>{label}</PrimaryButton>
      )}
      {red ? (
        <div
          role="tooltip"
          className="invisible absolute bottom-[calc(100%+8px)] right-0 z-20 w-[300px] rounded-lg bg-popover py-2 text-popover-foreground opacity-0 shadow-[0_0_0_1px_rgba(15,15,15,.05),0_3px_6px_rgba(15,15,15,.1),0_9px_24px_rgba(15,15,15,.2)] transition-opacity after:absolute after:inset-x-0 after:-bottom-2.5 after:h-2.5 group-focus-within/merge:visible group-focus-within/merge:opacity-100 group-hover/merge:visible group-hover/merge:opacity-100"
        >
          <div className="px-3.5 pb-1.5 text-xs font-medium text-muted-foreground">Why it cannot merge yet</div>
          {reasons.map((reason) => (
            <button
              key={reason.title}
              type="button"
              onClick={() => onShow(reason.tab)}
              className="mx-1 flex w-[calc(100%-8px)] items-start gap-2.5 rounded px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-state-hover"
            >
              <span aria-hidden="true">{reason.emoji}</span>
              <span className="min-w-0">
                <span className="block first-letter:uppercase">{reason.title}</span>
                <span className="block text-xs text-muted-foreground">{reason.hint}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}


function MergeRequestDetailView({
  project,
  iid,
  onBack,
  onProject,
  backLabel = "Merge requests",
  compact = false,
}: {
  project: string;
  iid: number;
  onBack?: () => void;
  onProject?: () => void;
  backLabel?: string;
  compact?: boolean;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const links = useLinks();
  const { spawn, spawningKey } = useSpawn();
  const mrKey = `mr:${project}!${iid}`;
  // The page draws from the merge request alone; the pipeline's jobs follow a
  // moment later (they need the pipeline id from the first answer).
  type MrCore = Omit<MergeRequestDetail, "jobs">;
  const [mrState, setMr] = useState<MrCore | null>(() => cachedRead<MrCore>(mrKey));
  const jobsKey = `${mrKey}:jobs`;
  const [jobsState, setJobs] = useState<Job[] | null>(() => cachedRead<Job[]>(jobsKey));
  const [error, setError] = useState<string | null>(null);
  const tabKey = `mr-tab:${project}!${iid}`;
  const rememberedTab = (): MrTab => {
    const known = stickyStore.get(tabKey) ?? readStored(tabKey);
    return known === "commits" || known === "changes" || known === "pipeline" || known === "discussion"
      ? known
      : "overview";
  };
  const [tab, setTabState] = useState<MrTab>(rememberedTab);
  const setTab = useCallback(
    (next: MrTab) => {
      stickyStore.set(tabKey, next);
      writeStored(tabKey, next);
      setTabState(next);
    },
    [tabKey],
  );
  useDirectory([project], { people: false });

  const load = useCallback(() => {
    rpc.call("getMergeRequest", { project, iid }).then(
      (result) => {
        cachedWrite(mrKey, result.mergeRequest);
        setMr(result.mergeRequest);
        setError(null);
        const pipelineId = result.mergeRequest.pipeline?.id ?? 0;
        if (pipelineId === 0) {
          setJobs([]);
          return;
        }
        rpc.call("getPipelineJobs", { project, id: pipelineId }).then(
          (jobsResult) => {
            const next: Job[] = jobsResult.jobs.map((job) => ({
              id: job.id,
              name: job.name,
              status: classifyJobStatus(job.status),
              rawStatus: job.status,
              url: job.url,
            }));
            cachedWrite(jobsKey, next);
            setJobs(next);
          },
          () => setJobs((prev) => prev ?? []),
        );
      },
      (err: unknown) => setError(errorText(err)),
    );
  }, [rpc, project, iid, mrKey, jobsKey]);
  useEffect(() => {
    setMr(cachedRead<MrCore>(mrKey));
    setJobs(cachedRead<Job[]>(jobsKey));
    // A different merge request opens on the tab it was last left on.
    setTabState(rememberedTab());
    load();
  }, [load, tabKey, jobsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // A running pipeline changes without anything telling the panel.
  usePolling(
    mrState !== null &&
      mrState.pipeline !== null &&
      !isTerminalPipelineStatus(mrState.pipeline.status),
    load,
    10000,
  );
  const { setAssignees, setReviewers, setLabels } = useItemMutations();
  const actions = usePipelineActions(project, load);
  const [mergeOpen, setMergeOpen] = useState(false);
  // Read synchronously by the toggles: a setState updater runs too late to
  // build the payload from (see the issue page).
  const mrRef = useRef<MrCore | null>(null);
  mrRef.current = mrState;
  // Reactions: the merge request's own come with the page; each comment's are
  // fetched for the comments on screen. A click shows at once and is undone if
  // GitLab refuses.
  const viewerName = useViewer();
  const [noteReactions, setNoteReactions] = useState<Record<string, Reaction[]>>({});
  const noteIds = (mrState?.discussions ?? [])
    .flatMap((discussion) => discussion.notes.map((note) => note.id))
    .filter((id) => id > 0)
    .slice(0, 80);
  const noteKey = noteIds.join(",");
  useEffect(() => {
    if (noteIds.length === 0) return;
    let live = true;
    rpc.call("getNoteReactions", { project, iid, noteIds }).then(
      (result) => {
        if (live) setNoteReactions(result.reactions);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [rpc, project, iid, noteKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const react = useCallback(
    (noteId: number | null, name: string, on: boolean) => {
      if (viewerName === null) return;
      const current = mrRef.current;
      const before = noteId === null ? current?.reactions ?? [] : noteReactions[String(noteId)] ?? [];
      const optimistic = withReaction(before, name, viewerName, on);
      const put = (value: Reaction[]) => {
        if (noteId === null) {
          const latest = mrRef.current;
          if (latest !== null) {
            mrRef.current = { ...latest, reactions: value };
            setMr(mrRef.current);
          }
        } else {
          setNoteReactions((prev) => ({ ...prev, [String(noteId)]: value }));
        }
      };
      put(optimistic);
      rpc.call("setReaction", { project, iid, noteId, name, on }).then(
        (result) => put(result.reactions),
        (err: unknown) => {
          put(before);
          toast.error(errorText(err));
        },
      );
    },
    [rpc, project, iid, viewerName, noteReactions],
  );
  const togglePerson = useCallback(
    (field: "assignees" | "reviewers", username: string, on: boolean) => {
      const current = mrRef.current;
      if (current === null) return;
      const next = toggled(current[field], username, on);
      mrRef.current = { ...current, [field]: next };
      setMr(mrRef.current);
      const call =
        field === "assignees"
          ? setAssignees(project, iid, next, "mr")
          : setReviewers(project, iid, next);
      call.catch((err: unknown) => {
        toast.error(errorText(err));
        load();
      });
    },
    [setAssignees, setReviewers, project, iid, load],
  );
  const toggleLabel = useCallback(
    (label: string, on: boolean) => {
      const current = mrRef.current;
      if (current === null) return;
      const next = toggled(current.labels, label, on);
      mrRef.current = { ...current, labels: next };
      setMr(mrRef.current);
      setLabels(project, iid, next, "mr").catch((err: unknown) => {
        toast.error(errorText(err));
        load();
      });
    },
    [setLabels, project, iid, load],
  );

  const promo = usePromotion(project, iid, mrState?.headSha ?? "");

  // A failed refresh keeps the page that was already loaded.
  if (error !== null && mrState === null) return <ErrorCallout error={error} onRetry={load} />;
  if (mrState === null) return <PageSkeleton />;

  const mrLinks = links[linkKey("mr", project, iid)];
  const mr: MergeRequestDetail = { ...mrState, jobs: jobsState ?? [] };
  const readiness = readinessOf(mr);
  const approveFirst =
    viewerName !== null &&
    awaitsViewer(
      {
        kind: "mr",
        project,
        iid,
        title: mr.title,
        state: mr.state,
        draft: mr.draft,
        author: mr.author,
        labels: mr.labels,
        assignees: mr.assignees,
        reviewers: mr.reviewers,
      },
      viewerName,
      { assigneesReview: uiSettings.assigneesReview },
    ) &&
    !mr.approvedBy.some((name) => name.toLowerCase() === viewerName.toLowerCase());
  const failedJobs = mr.jobs.filter((job) => job.status === "failure");
  const unresolved = mr.discussions.filter((entry) => entry.resolvable && !entry.resolved);
  const pipelineId = mr.pipeline?.id ?? 0;
  const canRetry =
    pipelineId > 0 &&
    retryableJobs(mr.jobs.map((job) => ({ status: job.rawStatus }))).length > 0;
  const verdict = reviewVerdict({
    author: mr.author,
    approvedBy: mr.approvedBy,
    reactions: mr.reactions,
    reactionApprovals: uiSettings.reactionApprovals,
  });
  const approvedVia = new Map(
    verdict.approvers.map((entry) => [entry.username.toLowerCase(), entry.via] as const),
  );

  const tabs: Array<{ id: MrTab; label: string; badge?: { text: string; bad: boolean } }> = [
    { id: "overview", label: "Overview" },
    {
      id: "commits",
      label: "Commits",
      ...(promo.data !== null && promo.data.commits.length > 0
        ? {
            badge: {
              // The tab counts commits; how many are cherry-picked lives on the tile.
              text: String(promo.data.commits.length),
              bad: false,
            },
          }
        : {}),
    },
    {
      id: "changes",
      label: "Changes",
      badge: { text: String(mr.changedFiles), bad: false },
    },
    {
      id: "pipeline",
      label: "Pipeline",
      ...(failedJobs.length > 0
        ? { badge: { text: `${failedJobs.length} failed`, bad: true } }
        : {}),
    },
    {
      id: "discussion",
      label: "Discussion",
      ...(unresolved.length > 0
        ? { badge: { text: `${unresolved.length} open`, bad: true } }
        : {}),
    },
  ];

  return (
    <div className="flex flex-col">
      <PageTopBar
        crumbs={[
          ...(onBack !== undefined ? [{ label: backLabel, onClick: onBack }] : []),
          ...(compact || onProject === undefined
            ? []
            : [{ label: shortProject(project), title: project, onClick: onProject }]),
          { label: `!${iid}` },
        ]}
        actions={
          <>
            <GhostButton
              disabled={spawningKey !== null}
              onClick={() => spawn("mr", project, iid)}
            >
              {spawningKey !== null ? "Starting…" : compact ? "⚡ Review" : "⚡ Review with agent"}
            </GhostButton>
            <GhostButton onClick={() => window.open(mr.url, "_blank")}>Open in GitLab ↗</GhostButton>
            <PageMoreMenu url={mr.url} />
          </>
        }
      />
      <article className={cn("@container mx-auto w-full pb-8", compact ? "pt-3" : "max-w-[960px] pt-8")}>
        <h1
          className={cn(
            "pb-2 font-bold leading-[1.2] text-foreground",
            compact ? "text-[24px]" : "text-[32px]",
          )}
        >
          {mr.title}
        </h1>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 pb-4 text-sm text-muted-foreground">
          <StateStatus state={mr.state} draft={mr.draft} />
          <Person username={mr.author} />
          <span>wants to merge</span>
          <CopyText value={mr.sourceBranch} />
          <span>into</span>
          <CopyText value={mr.targetBranch} />
          <span aria-hidden="true">·</span>
          <span title={formatDateTime(mr.updatedAt)}>updated {relativeTime(mr.updatedAt)}</span>
        </div>

        <div className={cn("grid grid-cols-2 gap-2 pb-2", promo.target !== "" ? "@[640px]:grid-cols-5" : "@[640px]:grid-cols-4")}>
          <ReadinessCell {...readiness.review} onClick={() => setTab("overview")} />
          <ReadinessCell {...readiness.pipeline} onClick={() => setTab("pipeline")} />
          <ReadinessCell {...readiness.discussions} onClick={() => setTab("discussion")} />
          <ReadinessCell {...readiness.conflicts} onClick={() => setTab("changes")} />
          {promo.target !== "" ? (
            <PromotionCell promo={promo} onClick={() => setTab("commits")} />
          ) : null}
        </div>
        <ReviewLine mr={mr} onReact={(name, on) => react(null, name, on)} />
        <div className="flex flex-wrap items-center gap-2 pb-4 pt-0">
          {mr.state !== "opened" ? (
            <span className="text-sm text-muted-foreground">
              This merge request is {mr.state}.
            </span>
          ) : readiness.blockers.length === 0 ? (
            <span className="inline-flex items-center gap-1.5 text-sm font-medium text-emerald-700 [.dark_&]:text-emerald-400">
              <StatusIcon tone="ok" />
              Ready to merge
            </span>
          ) : readiness.conflicts.tone === "wait" && readiness.blockers.length === 1 ? (
            // GitLab is still working out mergeability; that is not a blocker yet.
            <span className="text-sm text-muted-foreground">Checking merge status…</span>
          ) : (
            <span className="text-sm text-muted-foreground">
              <span className="font-medium text-foreground">Blocked:</span>{" "}
              {readiness.blockers.join(" · ")}
            </span>
          )}
          <span className="flex-1" />
          {canRetry ? (
            <GhostButton
              disabled={actions.busy === `pipeline-${pipelineId}`}
              onClick={() => actions.retryPipeline(pipelineId)}
            >
              Retry failed jobs
            </GhostButton>
          ) : null}
          {mr.state === "opened" ? (
            <ApproveButton project={project} iid={iid} mr={mr} onChanged={load} primary={approveFirst} />
          ) : null}
          {mr.state === "opened" ? (
            mr.mergeScheduled ? (
              <span className="text-sm text-muted-foreground">
                Merge scheduled: waiting for the pipeline
              </span>
            ) : (
              uiSettings.allowMerge ? <MergeButton
                mr={mr}
                readiness={readiness}
                demoted={approveFirst}
                onMerge={() => setMergeOpen(true)}
                onShow={setTab}
              /> : null
            )
          ) : null}
        </div>

        <MergeDialog
          project={project}
          iid={iid}
          mr={mr}
          blockers={readiness.blockers}
          pipelineRunning={readiness.pipeline.tone === "wait"}
          open={mergeOpen}
          onOpenChange={setMergeOpen}
          onMerged={() => {
            load();
            setTimeout(load, 1500);
          }}
        />
        <UnderlineTabs label="Merge request" className="mb-4">
          {tabs.map((entry) => (
            <UnderlineTab key={entry.id} active={tab === entry.id} onClick={() => setTab(entry.id)}>
              {entry.label}
              {entry.badge !== undefined ? (
                <Counter tone={entry.badge.bad ? "bad" : "neutral"}>{entry.badge.text}</Counter>
              ) : null}
            </UnderlineTab>
          ))}
        </UnderlineTabs>

        {tab === "commits" ? (
          <CommitsTab project={project} iid={iid} promo={promo} />
        ) : (
        <div className="grid grid-cols-1 gap-8 @[640px]:grid-cols-[minmax(0,1fr)_240px]">
          <div className="flex min-w-0 flex-col gap-5">
            {tab === "overview" ? (
              <>
                {failedJobs.slice(0, 2).map((job) => (
                  <BlockerCard key={job.id > 0 ? job.id : job.name} project={project} job={job} actions={actions} />
                ))}
                {failedJobs.length > 2 ? (
                  <button
                    type="button"
                    className="self-start text-sm text-muted-foreground underline underline-offset-4"
                    onClick={() => setTab("pipeline")}
                  >
                    {failedJobs.length - 2} more failed jobs
                  </button>
                ) : null}
                <section className="flex flex-col gap-1.5">
                  <h2 className="text-base font-semibold text-foreground">Description</h2>
                  <Clamp>
                    <PageBody16 body={mr.body} />
                  </Clamp>
                  <ReactionBar
                    reactions={mr.reactions}
                    fixed
                    className="pt-2"
                    onToggle={(name, on) => react(null, name, on)}
                  />
                </section>
                {unresolved.length > 0 ? (
                  <section className="flex flex-col gap-2">
                    <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
                      Unresolved <Counter tone="bad">{unresolved.length}</Counter>
                    </h2>
                    <div className="flex flex-col gap-3">
                      {unresolved.slice(0, 5).map((discussion) => (
                        <ThreadCard
                          key={discussion.id}
                          project={project}
                          iid={iid}
                          discussion={discussion}
                          onChanged={load}
                          noteReactions={noteReactions}
                          onReact={react}
                        />
                      ))}
                    </div>
                    {unresolved.length > 5 ? (
                      <button
                        type="button"
                        className="self-start text-sm text-muted-foreground underline underline-offset-4"
                        onClick={() => setTab("discussion")}
                      >
                        {unresolved.length - 5} more threads
                      </button>
                    ) : null}
                  </section>
                ) : null}
              </>
            ) : null}

            {tab === "changes" ? <ChangesList project={project} iid={iid} mr={mr} /> : null}

            {tab === "pipeline" ? (
              <PipelineTab
                project={project}
                pipeline={mr.pipeline}
                jobs={mr.jobs}
                actions={actions}
              />
            ) : null}

            {tab === "discussion" ? (
              <>
                {mr.discussions.length > 0 ? (
                  <div className="flex flex-col gap-4">
                    {/* Open threads first; everything else keeps GitLab's order. */}
                    {[...mr.discussions]
                      .sort(
                        (a, b) =>
                          Number(b.resolvable && !b.resolved) -
                          Number(a.resolvable && !a.resolved),
                      )
                      .map((discussion) => (
                        <ThreadCard
                          key={discussion.id}
                          project={project}
                          iid={iid}
                          discussion={discussion}
                          onChanged={load}
                          noteReactions={noteReactions}
                          onReact={react}
                        />
                      ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">No comments yet.</p>
                )}
                <PageComments
                  method="commentMergeRequest"
                  project={project}
                  iid={iid}
                  notes={[]}
                  onPosted={load}
                />
              </>
            ) : null}
          </div>

          <aside className="flex flex-col gap-4" aria-label="Details">
            <RailSection title="Reviewers">
              <PeoplePicker
                project={project}
                title="Reviewers"
                people={mr.reviewers}
                stack
                renderPerson={(username) => (
                  <span className="flex min-w-0 items-center gap-2">
                    <Person username={username} />
                    <ApprovalBadge via={approvedVia.get(username.toLowerCase()) ?? null} />
                  </span>
                )}
                onToggle={(username, on) => togglePerson("reviewers", username, on)}
              />
            </RailSection>
            <RailSection title="Assignee">
              <PeoplePicker
                project={project}
                title="Assignees"
                people={mr.assignees}
                stack
                onToggle={(username, on) => togglePerson("assignees", username, on)}
              />
            </RailSection>
            <RailSection title="Labels">
              <LabelPicker project={project} labels={mr.labels} onToggle={toggleLabel} />
            </RailSection>
            {mrLinks !== undefined && mrLinks.length > 0 ? (
              <RailSection title="Agents">
                <div className="flex flex-wrap gap-1.5 px-1.5">
                  <ThreadPills links={mrLinks} />
                </div>
              </RailSection>
            ) : null}
            <RailSection title="Created">
              <span className="px-1.5 text-sm text-foreground">{formatDateTime(mr.createdAt)}</span>
            </RailSection>
          </aside>
        </div>
        )}
      </article>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The thread side panel (threadPanelAction): auto-resolve the thread's own
// merge request (its environment branch's, else the one it was spawned to
// review) and show the compact page; fall back to a picker over open ones.
// ---------------------------------------------------------------------------

/** Notion's list view: page icon, title, properties on the right. */
function ListRow({
  title,
  onOpen,
  children,
}: {
  title: string;
  onOpen: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter") onOpen();
      }}
      className="group flex h-9 cursor-pointer items-center gap-2 rounded-md px-1.5 text-sm transition-colors hover:bg-state-hover"
    >
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
        {title}
      </span>
      {children}
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="flex flex-col gap-2 py-1">
      <Skeleton className="h-5 w-full" />
      <Skeleton className="h-5 w-5/6" />
      <Skeleton className="h-5 w-2/3" />
    </div>
  );
}

function MergeRequestPickerList({
  onPick,
}: {
  onPick: (project: string, iid: number) => void;
}) {
  const { items, error } = useItems({ kind: "mr", state: "open" });
  if (error !== null) return <ErrorCallout error={error} />;
  if (items === null) return <ListSkeleton />;
  if (items.length === 0) {
    return (
      <EmptyState message="No open merge requests in the tracked projects." />
    );
  }
  return (
    <div className="flex flex-col">
      {items.map((item) => (
        <ListRow
          key={linkKey("mr", item.project, item.iid)}
          title={item.title}
          onOpen={() => onPick(item.project, item.iid)}
        >
          <span className="shrink-0 text-muted-foreground">!{item.iid}</span>
          <StateStatus state={item.state} draft={item.draft} />
        </ListRow>
      ))}
    </div>
  );
}

function MergeRequestPanelTab({ threadId }: ExperimentalThreadTabProps) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [resolved, setResolved] = useState(false);
  const [selected, setSelected] = useSticky<{
    project: string;
    iid: number;
  } | null>(`thread-mr:${threadId}`, null);

  useEffect(() => {
    let cancelled = false;
    // A merge request picked by hand stays picked when the panel reopens.
    if (selected !== null) {
      setResolved(true);
      return;
    }
    rpc.call("mergeRequestForThread", { threadId }).then(
      (result) => {
        if (cancelled) return;
        if (result.mergeRequest !== null) setSelected(result.mergeRequest);
        setResolved(true);
      },
      () => {
        if (!cancelled) setResolved(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, threadId]);

  if (!resolved) return <PageSkeleton />;
  if (selected === null) {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted-foreground">
          No merge request is linked to this thread yet. Pick one:
        </p>
        <MergeRequestPickerList
          onPick={(project, iid) => setSelected({ project, iid })}
        />
      </div>
    );
  }
  return (
    <MergeRequestDetailView
      project={selected.project}
      iid={selected.iid}
      compact
      backLabel="All merge requests"
      onBack={() => setSelected(null)}
    />
  );
}

// ---------------------------------------------------------------------------
// New issue: an empty Notion page.
// ---------------------------------------------------------------------------

function NewIssueForm({
  projects,
  defaultProject,
  onCreated,
  onCancel,
}: {
  projects: ProjectInfo[];
  defaultProject: string | null;
  onCreated: (project: string, iid: number | null) => void;
  onCancel: () => void;
}) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [project, setProject] = useState(
    defaultProject ?? projects[0]?.project ?? "",
  );
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [creating, setCreating] = useState(false);
  const ready = !creating && title.trim().length > 0 && project.length > 0;

  const create = useCallback(() => {
    if (!ready) return;
    setCreating(true);
    rpc
      .call("createIssue", { project, title, body })
      .then((result) => {
        toast.success("Issue created");
        onCreated(project, result.iid);
      })
      .catch((err: unknown) => toast.error(errorText(err)))
      .finally(() => setCreating(false));
  }, [rpc, ready, project, title, body, onCreated]);

  const submitOnModEnter = (event: React.KeyboardEvent) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      create();
    }
  };

  return (
    <div className="flex flex-col">
      <PageTopBar
        crumbs={[{ label: "Issues", onClick: onCancel }, { label: "New issue" }]}
        actions={
          <>
            <GhostButton onClick={onCancel}>Cancel</GhostButton>
            <PrimaryButton disabled={!ready} onClick={create} title="Create (⌘/Ctrl+Enter)">
              {creating ? "Creating…" : "Create"}
            </PrimaryButton>
          </>
        }
      />
      <article className="mx-auto w-full max-w-[960px] pb-8 pt-8">
        <input
          type="text"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={submitOnModEnter}
          placeholder="Untitled"
          aria-label="Issue title"
          autoFocus
          className="w-full border-none bg-transparent pb-2 text-[32px] font-bold leading-[1.2] text-foreground placeholder:text-muted-foreground/30 focus:outline-none"
        />
        <div className="flex flex-col gap-0.5 py-1.5">
          <PropertyRow
            icon={ICONS.folder}
            label="Project"
            control={
              <Select value={project} onValueChange={setProject}>
                <SelectTrigger
                  className={cn(
                    PROPERTY_CONTROL_CLASS,
                    "h-auto w-auto justify-start border-none bg-transparent shadow-none focus:ring-0 [&>svg]:hidden",
                  )}
                  aria-label="Project"
                >
                  <SelectValue placeholder="Empty" />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((entry) => (
                    <SelectItem key={entry.project} value={entry.project}>
                      {entry.project}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
        </div>
        <div className="mt-2 border-t border-border/70 pt-6">
          <Textarea
            value={body}
            onChange={(event) => setBody(event.target.value)}
            onKeyDown={submitOnModEnter}
            placeholder="Write a description in Markdown…"
            aria-label="Issue description"
            rows={12}
            className="resize-none border-none bg-transparent px-0 py-0 text-base leading-normal shadow-none placeholder:text-muted-foreground/50 focus-visible:ring-0"
          />
        </div>
      </article>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The panel: header content, the glab banner, routed body.
// ---------------------------------------------------------------------------

function PanelHeader() {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const status = useStatus();
  const [syncing, setSyncing] = useState(false);
  const [failed, setFailed] = useState(false);
  const refresh = useCallback(() => {
    setSyncing(true);
    setFailed(false);
    rpc
      .call("refresh")
      .catch(() => setFailed(true))
      .finally(() => setSyncing(false));
  }, [rpc]);
  return (
    <>
      <span className="hidden text-xs text-muted-foreground sm:inline">
        {failed
          ? "Sync failed — check `glab auth status`"
          : status === null
            ? "Loading…"
            : status.glabOk
              ? `${status.projects.length} project${status.projects.length === 1 ? "" : "s"} · synced ${
                  status.lastSyncedAt !== null
                    ? relativeTime(status.lastSyncedAt)
                    : "never"
                }`
              : "GitLab CLI not authenticated"}
      </span>
      <Button
        size="sm"
        variant="ghost"
        className="size-7 gap-1.5 px-0 text-xs text-muted-foreground hover:text-foreground sm:h-7 sm:w-auto sm:px-2.5"
        disabled={syncing}
        onClick={refresh}
        aria-label={syncing ? "Syncing GitLab data" : "Refresh GitLab data"}
      >
        <RefreshIcon className={syncing ? "animate-spin" : undefined} />
        <span className="hidden sm:inline">
          {syncing ? "Syncing…" : "Sync"}
        </span>
      </Button>
    </>
  );
}

function RefreshIcon({ className }: { className?: string }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 0 0-15.2-6.5L3 8" />
      <path d="M3 3v5h5" />
      <path d="M3 12a9 9 0 0 0 15.2 6.5L21 16" />
      <path d="M16 16h5v5" />
    </svg>
  );
}

const QUERY_KEY = "gitlab-ui:query";
const DEFAULT_QUERY = "is:open ";

/** Shown whenever `glab` is missing, logged out, or cannot reach its host. */
function StatusBanner({ error }: { error: string | null }) {
  return (
    <Callout icon="⚠️" tone="warn" className="mb-6" {...(error !== null && error.length > 0 ? { details: error } : {})}>
      <div className="font-semibold text-foreground">Can&apos;t reach GitLab</div>
      <div className="text-muted-foreground">
        Check the VPN. If it is on, run{" "}
        <code className="rounded bg-foreground/[0.07] px-1 py-0.5 font-mono text-[13px] text-foreground">glab auth login</code>{" "}
        and reload the plugin. Cached items stay readable; edits fail until then.
      </div>
    </Callout>
  );
}

function GitlabRoutedBody({
  route,
  navigate,
  status,
  query,
  onQuery,
}: {
  route: Route;
  navigate: (route: Route) => void;
  status: Status | null;
  query: string;
  onQuery: (query: string) => void;
}) {
  const projects = status?.projects ?? [];
  if (status !== null && status.glabOk && status.projects.length === 0) {
    return (
      <Callout icon="💡">
        No GitLab projects tracked yet. Create a BB project whose checkout has a
        GitLab origin remote, or add projects with the extraProjects plugin
        setting.
      </Callout>
    );
  }
  if (route.view === "issue") {
    return (
      <IssueDetailView
        project={route.project}
        iid={route.iid}
        onBack={() => navigate({ view: "issues" })}
        onProject={() => {
          onQuery(withQualifier(withoutQualifiers(query, (key) => key === "project"), "project", route.project));
          navigate({ view: "issues" });
        }}
      />
    );
  }
  if (route.view === "merge_request") {
    return (
      <MergeRequestDetailView
        project={route.project}
        iid={route.iid}
        onBack={() => navigate({ view: "merge_requests" })}
        onProject={() => {
          onQuery(withQualifier(withoutQualifiers(query, (key) => key === "project"), "project", route.project));
          navigate({ view: "merge_requests" });
        }}
      />
    );
  }
  if (route.view === "pipeline") {
    return (
      <PipelineDetailView
        project={route.project}
        id={route.id}
        onBack={() => navigate({ view: "pipelines" })}
        onProject={() => {
          stickyStore.set("pipelines:project", route.project);
          navigate({ view: "pipelines" });
        }}
      />
    );
  }
  if (route.view === "pipelines") {
    return <PipelinesView navigate={navigate} projects={projects} />;
  }
  if (route.view === "branches") {
    return <BranchesView navigate={navigate} projects={projects} />;
  }
  if (route.view === "new") {
    return (
      <NewIssueForm
        projects={projects}
        defaultProject={queryProject(
          parseItemQuery(query),
          projects.map((entry) => entry.project),
        )}
        onCreated={(project, iid) =>
          navigate(
            iid !== null
              ? { view: "issue", project, iid }
              : { view: "issues" },
          )
        }
        onCancel={() => navigate({ view: "issues" })}
      />
    );
  }
  return (
    <DatabaseView
      route={route}
      navigate={navigate}
      projects={projects}
      query={query}
      onQuery={onQuery}
    />
  );
}

/** Gives every avatar below it the signed-in user, so "you" gets a ring. */
function ViewerScope({ children }: { children: React.ReactNode }) {
  const viewer = useViewer();
  return <ViewerContext.Provider value={viewer}>{children}</ViewerContext.Provider>;
}

function GitlabPanel({ subPath }: PluginNavPanelProps) {
  const bbNavigate = useBbNavigate();
  // Opening the panel with no target lands where you left it.
  const restoreTo = subPath === "" ? readStored(ROUTE_KEY) : null;
  useEffect(() => {
    if (restoreTo !== null && restoreTo !== "") {
      bbNavigate.toPluginPanel(PANEL_PATH, { subPath: restoreTo });
    }
    // Only on first render of this mount.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (subPath !== "") writeStored(ROUTE_KEY, subPath);
  }, [subPath]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollKey = `scroll:${subPath}`;
  // Remember where each page was scrolled to, and return there once its
  // content has loaded (a list is empty on the first frame).
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const wanted = Number(stickyStore.get(scrollKey) ?? 0);
    if (wanted > 0) {
      const timers = [60, 250, 700, 1500].map((delay) =>
        setTimeout(() => {
          if (element.scrollTop < wanted) element.scrollTop = wanted;
        }, delay),
      );
      return () => timers.forEach(clearTimeout);
    }
  }, [scrollKey]);
  const [route, navigate] = useSubPathRoute(subPath);
  const status = useStatus();
  const [query, setQueryState] = useState(() => {
    try {
      return window.localStorage.getItem(QUERY_KEY) ?? DEFAULT_QUERY;
    } catch {
      return DEFAULT_QUERY;
    }
  });
  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    try {
      window.localStorage.setItem(QUERY_KEY, next);
    } catch {
      // private mode / storage disabled — the filter just won't persist
    }
  }, []);
  return (
    <ViewerScope>
    <div
      ref={scrollRef}
      onScroll={(event) => stickyStore.set(scrollKey, event.currentTarget.scrollTop)}
      className="min-h-0 flex-1 overflow-y-auto px-4 pb-24 pt-3 sm:px-8 xl:px-12 2xl:px-24"
    >
      {status !== null && !status.glabOk ? (
        <StatusBanner error={status.glabError} />
      ) : null}
      <GitlabRoutedBody
        route={route}
        navigate={navigate}
        status={status}
        query={query}
        onQuery={setQuery}
      />
    </div>
    </ViewerScope>
  );
}

// ---------------------------------------------------------------------------
// Homepage section: the newest open issues as a Notion list, scoped to the
// project in view when that project has a GitLab remote.
// ---------------------------------------------------------------------------

const HOMEPAGE_ROWS = 5;

function RecentIssuesSection({ projectId }: PluginHomepageSectionProps) {
  const navigate = useBbNavigate();
  const status = useStatus();
  const { spawn, spawningKey } = useSpawn();
  // A homepage project with no GitLab remote (and the no-project case) shows
  // every tracked project's issues rather than an accidental match on null.
  const scoped =
    projectId === null
      ? null
      : (status?.projects.find((entry) => entry.bbProjectId === projectId)
          ?.project ?? null);
  const { items, error } = useItems({
    kind: "issue",
    project: scoped,
    state: "open",
  });
  useDirectory(
    items === null ? [] : [...new Set(items.slice(0, HOMEPAGE_ROWS).map((item) => item.project))],
    { people: false },
  );

  if (error !== null) return <ErrorCallout error={error} />;
  if (items === null) return <ListSkeleton />;
  if (items.length === 0) {
    return <EmptyState message="No open GitLab issues." className="py-6" />;
  }
  return (
    <div className="flex flex-col">
      {items.slice(0, HOMEPAGE_ROWS).map((item) => (
        <ListRow
          key={linkKey("issue", item.project, item.iid)}
          title={item.title}
          onOpen={() =>
            navigate.toPluginPanel(PANEL_PATH, {
              subPath: routeToSubPath({
                view: "issue",
                project: item.project,
                iid: item.iid,
              }),
            })
          }
        >
          <span className="shrink-0 text-muted-foreground">#{item.iid}</span>
          <span className="hidden shrink-0 items-center gap-1.5 sm:flex">
            <LabelTags labels={item.labels} max={2} />
          </span>
          <ChipButton
            className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            disabled={spawningKey !== null}
            aria-label={`Send agent to issue #${item.iid}`}
            onClick={(event) => {
              event.stopPropagation();
              spawn("issue", item.project, item.iid);
            }}
          >
            {spawningKey === linkKey("issue", item.project, item.iid)
              ? "…"
              : "⚡ AGENT"}
          </ChipButton>
        </ListRow>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// New-thread dashboard. Layout, groups, order, rows and collapsed groups come
// from the plugin settings: "counters" (tiles over one list) or "sections"
// (Notion-style toggles).
// ---------------------------------------------------------------------------

type HomeGroup = "action" | "ready" | "review" | "waiting" | "drafts" | "issues";
interface HomeItem {
  group: "action" | "ready" | "review" | "waiting";
  project: string;
  iid: number;
  title: string;
  author: string;
  draft: boolean;
  status: string;
  updatedAt: string;
  url: string;
}
interface HomeRow {
  kind: Kind;
  project: string;
  iid: number;
  title: string;
  author: string;
  updatedAt: string;
  reason: { text: string; tone: string } | null;
  labels: string[];
}

interface ContributionCalendarData {
  host: string;
  startDate: string;
  endDate: string;
  totalCommits: number;
  projects: number;
  complete: boolean;
  days: { date: string; count: number; additions: number; deletions: number; projects?: { name: string; count: number }[] }[];
}

const CONTRIBUTION_LEVELS = [
  "bg-foreground/[0.06]",
  "bg-[#f6c8ad] [.dark_&]:bg-[#5d2b1b]",
  "bg-[#f49c6c] [.dark_&]:bg-[#9b421f]",
  "bg-[#e56b35] [.dark_&]:bg-[#d45c2a]",
  "bg-[#ad421b] [.dark_&]:bg-[#fc6d26]",
] as const;

function contributionLevel(count: number): number {
  if (count === 0) return 0;
  if (count < 3) return 1;
  if (count < 7) return 2;
  if (count < 15) return 3;
  return 4;
}

type ContributionDayData = ContributionCalendarData["days"][number];

/** "Thu, Sep 3, 2026" for a yyyy-mm-dd key, read as a calendar date. */
function formatDayKey(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
  });
}

/** The dark hover card over a heatmap day: commits, lines, projects. */
function ContributionTooltip({ date, day, anchor }: { date: string; day: ContributionDayData | undefined; anchor: DOMRect }) {
  const number = new Intl.NumberFormat("en-US");
  const count = day?.count ?? 0;
  const projects = day?.projects ?? [];
  return (
    <div
      role="tooltip"
      style={{ left: anchor.left + anchor.width / 2, top: anchor.top - 8 }}
      className="pointer-events-none fixed z-50 min-w-[180px] -translate-x-1/2 -translate-y-full rounded-lg bg-[#2f2f2f] px-2.5 py-2 text-xs leading-[1.45] text-white shadow-[0_4px_14px_rgba(0,0,0,.25)] [.dark_&]:bg-[#3a3a3a] [.dark_&]:shadow-[0_0_0_1px_rgba(255,255,255,.08),0_4px_14px_rgba(0,0,0,.5)]"
    >
      <div className="text-[13px] font-semibold">
        {count === 0 ? "No commits" : `${number.format(count)} commit${count === 1 ? "" : "s"}`}
      </div>
      <div className="text-white/60">{formatDayKey(date)}</div>
      {count > 0 ? (
        <div className="mt-0.5 flex gap-2.5 tabular-nums">
          <span className="text-[#7fd19b]">+{number.format(day?.additions ?? 0)}</span>
          <span className="text-[#f09a95]">−{number.format(day?.deletions ?? 0)}</span>
          <span className="text-white/60">lines</span>
        </div>
      ) : null}
      {projects.length > 0 ? (
        <div className="mt-1.5 flex flex-col gap-px border-t border-white/[0.12] pt-1.5">
          {projects.slice(0, 4).map((entry) => (
            <span key={entry.name} className="flex justify-between gap-3">
              <span className="truncate">{entry.name}</span>
              <span className="tabular-nums text-white/60">{entry.count}</span>
            </span>
          ))}
          {projects.length > 4 ? <span className="text-white/60">+{projects.length - 4} more</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Every yyyy-mm-dd from `from` to `to`, inclusive. */
function dayKeysBetween(from: string, to: string): string[] {
  const keys: string[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    keys.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return keys;
}

function shiftDayKey(key: string, days: number): string {
  const date = new Date(`${key}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Monday 0 … Sunday 6. */
function weekdayIndex(key: string): number {
  return (new Date(`${key}T00:00:00Z`).getUTCDay() + 6) % 7;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/**
 * The Month view: a Monday-first calendar of the last 30 days and, beside it,
 * where those commits went by project. It is drawn over the year grid, which
 * stays mounted but hidden, so the widget keeps the same size in both views.
 */
function ContributionMonth({ startKey, endDate, days }: {
  startKey: string;
  endDate: string;
  days: ContributionCalendarData["days"];
}) {
  const byDate = useMemo(() => new Map(days.map((day) => [day.date, day])), [days]);
  const [hover, setHover] = useState<{ date: string; anchor: DOMRect } | null>(null);
  const inPeriod = days.filter((day) => day.date >= startKey && day.date <= endDate);
  const projects = new Map<string, number>();
  for (const day of inPeriod) {
    for (const entry of day.projects ?? []) projects.set(entry.name, (projects.get(entry.name) ?? 0) + entry.count);
  }
  const ranked = [...projects.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  const top = ranked[0]?.[1] ?? 1;
  const best = inPeriod.reduce<ContributionDayData | null>((winner, day) => (winner === null || day.count > winner.count ? day : winner), null);
  const first = shiftDayKey(startKey, -weekdayIndex(startKey));
  const last = shiftDayKey(endDate, 6 - weekdayIndex(endDate));
  const keys = dayKeysBetween(first, last);
  return (
    <div className="flex h-full min-w-0 gap-5" onMouseLeave={() => setHover(null)}>
      <div
        className="grid shrink-0 gap-x-1 gap-y-[3px]"
        style={{ gridTemplateColumns: "repeat(7, 44px)", gridTemplateRows: `14px repeat(${keys.length / 7}, minmax(0, 1fr))` }}
      >
        {["M", "T", "W", "T", "F", "S", "S"].map((name, index) => (
          <span key={index} className="text-center text-[10px] leading-[14px] text-muted-foreground">{name}</span>
        ))}
        {keys.map((key) => {
          const inside = key >= startKey && key <= endDate;
          const count = byDate.get(key)?.count ?? 0;
          const level = inside ? contributionLevel(count) : 0;
          const date = new Date(`${key}T00:00:00Z`);
          const label = inside && (date.getUTCDate() === 1 || key === startKey)
            ? date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
            : String(date.getUTCDate());
          return (
            <span
              key={key}
              aria-label={inside ? `${formatDayKey(key)}: ${count} commit${count === 1 ? "" : "s"}` : undefined}
              onMouseEnter={inside ? (event) => setHover({ date: key, anchor: event.currentTarget.getBoundingClientRect() }) : undefined}
              className={cn(
                "flex min-h-0 items-center justify-center rounded-[5px] text-[11px] tabular-nums",
                !inside
                  ? "text-muted-foreground/40"
                  : cn(CONTRIBUTION_LEVELS[level], level >= 3 ? "font-medium text-white" : level >= 1 ? "text-foreground/80" : "text-muted-foreground"),
                inside && key === endDate && "ring-[1.5px] ring-[rgb(35,131,226)]",
                hover?.date === key && "outline outline-[1.5px] outline-offset-1 outline-foreground",
              )}
            >
              {label.length > 2 ? <span className="text-[10px]">{label}</span> : label}
            </span>
          );
        })}
      </div>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-2 pt-[17px]">
        {ranked.length > 0 ? (
          <>
            <span className="text-xs text-muted-foreground">By project</span>
            {ranked.map(([name, count]) => (
              <span key={name} className="grid min-w-0 grid-cols-[minmax(0,110px)_1fr_48px] items-center gap-2.5 text-[13px]">
                <span className="truncate" title={name}>{name}</span>
                <span className="h-2 overflow-hidden rounded-full bg-foreground/[0.07]">
                  <span className="block h-full rounded-full bg-[#e56b35] [.dark_&]:bg-[#d45c2a]" style={{ width: `${(count / top) * 100}%` }} />
                </span>
                <span className="text-right font-semibold tabular-nums">{count}</span>
              </span>
            ))}
          </>
        ) : (
          <span className="text-xs text-muted-foreground">No commits in the last 30 days.</span>
        )}
        {best !== null && best.count > 0 ? (
          <span className="flex items-center justify-between gap-2.5 border-t border-border/70 pt-2 text-[13px] text-muted-foreground">
            Best day
            <span className="font-medium text-foreground">
              {new Date(`${best.date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })} · {best.count}
            </span>
          </span>
        ) : null}
      </div>
      {hover !== null ? <ContributionTooltip date={hover.date} day={byDate.get(hover.date)} anchor={hover.anchor} /> : null}
    </div>
  );
}

function ContributionGrid({ weeks, endDate, days }: {
  weeks: Array<Array<{ date: string; count: number; inRange: boolean }>>;
  endDate: string;
  days: ContributionCalendarData["days"];
}) {
  const byDate = useMemo(() => new Map(days.map((day) => [day.date, day])), [days]);
  const [hover, setHover] = useState<{ date: string; anchor: DOMRect } | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  useEffect(() => {
    const element = gridRef.current;
    if (!element) return;
    const resizeObserver = new ResizeObserver(([entry]) => {
      if (entry) setGridWidth(entry.contentRect.width);
    });
    resizeObserver.observe(element);
    return () => resizeObserver.disconnect();
  }, []);

  // Keep cells legible in narrow panes instead of adding a second scrollbar.
  const visibleCount = gridWidth > 0 ? Math.max(1, Math.floor((gridWidth + 2) / 10)) : weeks.length;
  const visibleWeeks = weeks.slice(-visibleCount);
  const columns = { gridTemplateColumns: `repeat(${visibleWeeks.length}, minmax(0, 1fr))` };
  const monthLabels = visibleWeeks.map((week, index) => {
    const monthStart = week.find((day) => day.inRange && day.date.endsWith("-01"))?.date;
    const month = monthStart?.slice(0, 7) ?? (index === 0 ? week.find((day) => day.inRange)?.date.slice(0, 7) : undefined);
    return month
      ? new Date(`${month}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "short", timeZone: "UTC" })
      : "";
  });

  return (
    <div className="flex min-w-0 gap-2" onMouseLeave={() => setHover(null)}>
      <div className="grid shrink-0 grid-rows-7 gap-[2px] pt-[22px] text-[10px] leading-none text-muted-foreground">
        {["", "Mon", "", "Wed", "", "Fri", ""].map((day, index) => <span key={index} className="flex w-6 items-center">{day}</span>)}
      </div>
      <div ref={gridRef} className="min-w-0 max-w-[800px] flex-1">
        <div className="mb-1.5 grid gap-[2px]" style={columns}>
          {monthLabels.map((month, index) => <span key={index} className="h-4 whitespace-nowrap text-[10px] leading-4 text-muted-foreground">{month}</span>)}
        </div>
        <div className="grid gap-[2px]" style={columns}>
          {visibleWeeks.map((week) => (
            <div key={week[0]?.date} className="grid min-w-0 grid-rows-7 gap-[2px]">
              {week.map((day) => (
                <span
                  key={day.date}
                  aria-label={day.inRange ? `${formatDayKey(day.date)}: ${day.count} commit${day.count === 1 ? "" : "s"}` : undefined}
                  onMouseEnter={day.inRange ? (event) => setHover({ date: day.date, anchor: event.currentTarget.getBoundingClientRect() }) : undefined}
                  className={cn(
                    "aspect-square w-full rounded-[2px]",
                    day.inRange ? CONTRIBUTION_LEVELS[contributionLevel(day.count)] : "bg-transparent",
                    day.date === endDate && "ring-1 ring-[rgb(35,131,226)] ring-offset-1 ring-offset-background",
                    hover?.date === day.date && "outline outline-[1.5px] outline-offset-1 outline-foreground",
                  )}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
      {hover !== null ? <ContributionTooltip date={hover.date} day={byDate.get(hover.date)} anchor={hover.anchor} /> : null}
    </div>
  );
}

function ContributionCalendar({ host }: { host: string | null }) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const cacheKey = `contribution-calendar:${host}:${timeZone}`;
  const [data, setData] = useState<ContributionCalendarData | null>(() => cachedRead(cacheKey));
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    if (host === null) return;
    rpc.call("contributionCalendar", { host, timeZone }).then(
      (value) => { cachedWrite(cacheKey, value); setData(value); setError(null); },
      (cause: unknown) => setError(errorText(cause)),
    );
  }, [rpc, host, timeZone, cacheKey]);
  useEffect(() => { load(); }, [load]);
  if (host === null) return null;
  if (data === null) {
    return (
      <section className={cn(CARD, "px-4 py-3")} aria-label="Your GitLab commits">
        <div className="mb-3 text-sm font-semibold text-foreground">Your commits</div>
        {error ? <div className="flex items-center gap-2 text-xs text-muted-foreground"><span>Could not load your activity.</span><Button size="sm" variant="ghost" onClick={load}>Retry</Button></div> : <Skeleton className="h-32 w-full" />}
      </section>
    );
  }

  const byDate = new Map(data.days.map((day) => [day.date, day.count]));
  const start = new Date(`${data.startDate}T00:00:00Z`);
  const end = new Date(`${data.endDate}T00:00:00Z`);
  const first = new Date(start);
  first.setUTCDate(first.getUTCDate() - first.getUTCDay());
  const weeks: Array<Array<{ date: string; count: number; inRange: boolean }>> = [];
  for (let weekStart = new Date(first); weekStart <= end; weekStart.setUTCDate(weekStart.getUTCDate() + 7)) {
    const week = Array.from({ length: 7 }, (_, dayOffset) => {
      const date = new Date(weekStart);
      date.setUTCDate(date.getUTCDate() + dayOffset);
      const key = date.toISOString().slice(0, 10);
      return { date: key, count: byDate.get(key) ?? 0, inRange: date >= start && date <= end };
    });
    weeks.push(week);
  }
  return <ContributionSummary data={data} error={error} weeks={weeks} />;
}

const CONTRIBUTION_PERIODS = [
  { id: "month", label: "Month", days: 30 },
  { id: "year", label: "Year", days: 365 },
] as const;

function ContributionSummary({
  data,
  error,
  weeks,
}: {
  data: ContributionCalendarData;
  error: string | null;
  weeks: Array<Array<{ date: string; count: number; inRange: boolean }>>;
}) {
  const [period, setPeriod] = useSticky<(typeof CONTRIBUTION_PERIODS)[number]["id"]>("contribution-period", "year");
  const number = new Intl.NumberFormat();
  const chosen = CONTRIBUTION_PERIODS.find((entry) => entry.id === period) ?? CONTRIBUTION_PERIODS[1];
  const periodStart = new Date(`${data.endDate}T00:00:00Z`);
  periodStart.setUTCDate(periodStart.getUTCDate() - chosen.days + 1);
  const startKey = periodStart.toISOString().slice(0, 10);
  const inPeriod = data.days.filter((day) => day.date >= startKey && day.date <= data.endDate);
  const sum = (key: "count" | "additions" | "deletions") => inPeriod.reduce((total, day) => total + day[key], 0);
  const commits = sum("count");
  const stats = [
    { label: "Commits", value: number.format(commits) },
    { label: "Lines added", value: `+${number.format(sum("additions"))}`, tone: "text-emerald-700 [.dark_&]:text-emerald-400" },
    { label: "Lines removed", value: `−${number.format(sum("deletions"))}`, tone: "text-red-700 [.dark_&]:text-red-400" },
    { label: "Active days", value: number.format(inPeriod.filter((day) => day.count > 0).length) },
  ];

  return (
    <section className={cn(CARD, "px-4 py-3")} aria-label="Your GitLab commits">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold text-foreground">Your commits</span>
        <SegmentedControl
          label="Period"
          value={chosen.id}
          options={CONTRIBUTION_PERIODS.map((entry) => ({ value: entry.id, label: entry.label }))}
          onChange={setPeriod}
        />
      </div>
      <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {stats.map((stat) => (
          <div key={stat.label} className="min-w-0 rounded-[10px] bg-background px-3 py-2 shadow-[inset_0_0_0_1px_var(--border)]">
            <div className="truncate text-xs text-muted-foreground">{stat.label}</div>
            <div className={cn("text-lg font-semibold tabular-nums text-foreground", stat.tone)}>{stat.value}</div>
          </div>
        ))}
      </div>
      {/* The year grid always sets the size; Month draws over it, so switching never resizes the widget. */}
      <div className="relative">
        <div className={cn(chosen.id !== "year" && "invisible")} aria-hidden={chosen.id !== "year"}>
          <ContributionGrid weeks={weeks} endDate={data.endDate} days={data.days} />
        </div>
        {chosen.id === "month" ? (
          <div className="absolute inset-0">
            <ContributionMonth startKey={startKey} endDate={data.endDate} days={data.days} />
          </div>
        ) : null}
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {error
            ? "Could not refresh; showing the last load."
            : `Commits you authored, merges excluded, on any branch of ${data.projects} tracked project${data.projects === 1 ? "" : "s"} · ${data.host}${data.complete ? "" : " · capped at 4,000 per project"}`}
        </span>
        <span className="flex items-center gap-1">Less {CONTRIBUTION_LEVELS.map((color, index) => <i key={index} className={cn("h-[9px] w-[9px] rounded-[2px]", color)} />)} More</span>
      </div>
    </section>
  );
}

const HOME_GROUPS: Record<HomeGroup, { emoji: string; label: string; empty: string }> = {
  action: { emoji: "🔥", label: "Needs your action", empty: "Nothing is waiting on you." },
  ready: { emoji: "✅", label: "Ready to merge", empty: "None of your merge requests is ready yet." },
  review: { emoji: "👀", label: "Waiting for your review", empty: "No review requests." },
  waiting: { emoji: "⏳", label: "Waiting on others", empty: "No merge requests waiting on others." },
  drafts: { emoji: "📝", label: "Your drafts", empty: "No draft merge requests." },
  issues: { emoji: "🙋", label: "Issues assigned to you", empty: "No open issues assigned to you." },
};

const HOME_TONE: Record<string, string> = {
  bad: "bg-red-500/[0.12] text-red-700 [.dark_&]:text-red-300",
  warn: "bg-amber-500/[0.15] text-amber-800 [.dark_&]:text-amber-300",
  ok: "bg-emerald-600/[0.14] text-emerald-800 [.dark_&]:text-emerald-300",
  info: "bg-[rgba(35,131,226,.1)] text-[rgb(35,131,226)]",
  neutral: "bg-foreground/[0.07] text-muted-foreground",
};

/**
 * Moves the New thread composer to the bottom of the page and centres what is
 * above it. bb draws that page; these selectors are its stable test ids, and
 * the style lives only while the dashboard is mounted with the setting on.
 */
const COMPOSER_AT_BOTTOM_CSS = `
[data-testid="root-compose-compact-home"] { min-height: 100%; padding-top: 24px; }
[data-testid="root-compose-compact-home"] > [data-testid="plugin-homepage-sections"] { order: 1; margin-block: auto; padding-bottom: 24px; }
[data-testid="root-compose-compact-home"] > [data-testid="root-compose-compact-composer"] {
  order: 2; position: sticky; bottom: 0; z-index: 5; padding-bottom: 16px; background: var(--background);
}`;

function useComposerAtBottom(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const style = document.createElement("style");
    style.dataset.gitlabUi = "composer-at-bottom";
    style.textContent = COMPOSER_AT_BOTTOM_CSS;
    document.head.appendChild(style);
    return () => style.remove();
  }, [on]);
}

function HomeDashboard({ projectId }: PluginHomepageSectionProps) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const navigate = useBbNavigate();
  const status = useStatus();
  const settings = useUiSettings();
  useComposerAtBottom(settings.homeComposerAtBottom);
  const viewer = useViewer();
  const { spawn, spawningKey } = useSpawn();
  const scoped =
    projectId === null
      ? null
      : (status?.projects.find((entry) => entry.bbProjectId === projectId)?.project ?? null);
  const heatmapHost = scoped?.split("/")[0] ?? status?.hosts[0] ?? null;
  const heatmap = <ContributionCalendar key={heatmapHost ?? ""} host={heatmapHost} />;
  const groups = settings.homeGroups.filter((id): id is HomeGroup => id in HOME_GROUPS);
  const wantsMrs = groups.some((id) => id !== "issues");
  const cacheKey = `home-dashboard:${scoped ?? "all"}`;
  const [items, setItems] = useState<HomeItem[] | null>(() => cachedRead<HomeItem[]>(cacheKey));
  const [error, setError] = useState<string | null>(null);
  const issues = useItems({ kind: "issue", project: scoped, state: "open" });
  const [picked, setPicked] = useSticky<HomeGroup | null>("home-group", null);
  const [toggled, setToggled] = useSticky<Record<string, boolean>>("home-collapsed", {});
  const load = useCallback(() => {
    rpc.call("homeDashboard", { project: scoped }).then(
      (result) => {
        cachedWrite(cacheKey, result.items);
        setItems(result.items);
        setError(null);
      },
      (err: unknown) => setError(errorText(err)),
    );
  }, [rpc, scoped, cacheKey]);
  useEffect(() => {
    if (status === null || !wantsMrs || settings.homeLayout === "off") return;
    load();
  }, [load, status === null, wantsMrs, settings.homeLayout]); // eslint-disable-line react-hooks/exhaustive-deps
  useRealtime("data-changed", load);

  if (settings.homeLayout === "off" || groups.length === 0) return null;
  if (wantsMrs && items === null) return <div className="flex flex-col gap-3">{heatmap}{error !== null ? <ErrorCallout error={error} /> : <ListSkeleton />}</div>;

  // Rows per group, from the one MR answer and the cached issues.
  const splitDrafts = groups.includes("drafts");
  const rowsOf = (id: HomeGroup): HomeRow[] => {
    if (id === "issues") {
      const me = viewer?.toLowerCase();
      return (issues.items ?? [])
        .filter((item) => me !== undefined && item.assignees.some((login) => login.toLowerCase() === me))
        .map((item) => ({ kind: "issue", project: item.project, iid: item.iid, title: item.title, author: item.author, updatedAt: item.updatedAt, reason: null, labels: item.labels }));
    }
    return (items ?? [])
      .filter((item) =>
        id === "drafts"
          ? item.draft && item.group === "waiting"
          : item.group === id && !(splitDrafts && id === "waiting" && item.draft),
      )
      .map((item) => ({ kind: "mr", project: item.project, iid: item.iid, title: item.title, author: item.author, updatedAt: item.updatedAt, reason: dashboardReason(item), labels: [] }));
  };
  const all = groups.map((id) => ({ id, rows: rowsOf(id) }));
  const visible = settings.homeHideEmpty ? all.filter((entry) => entry.rows.length > 0) : all;
  if (visible.length === 0) return <p className="px-2 py-3 text-sm text-muted-foreground">Nothing needs you in GitLab right now.</p>;
  const limit = settings.homeRows;

  const open = (row: HomeRow) =>
    navigate.toPluginPanel(PANEL_PATH, {
      subPath: routeToSubPath(
        row.kind === "mr"
          ? { view: "merge_request", project: row.project, iid: row.iid }
          : { view: "issue", project: row.project, iid: row.iid },
      ),
    });
  const list = (id: HomeGroup, rows: HomeRow[]) =>
    rows.length === 0 ? (
      <p className="px-2 py-2 text-sm text-muted-foreground">{HOME_GROUPS[id].empty}</p>
    ) : (
      <>
        {rows.slice(0, limit).map((row) => {
          const busy = spawningKey === linkKey(row.kind, row.project, row.iid);
          return (
            <div
              key={`${row.kind}:${row.project}!${row.iid}`}
              role="button"
              tabIndex={0}
              onClick={() => open(row)}
              onKeyDown={(event) => {
                if (event.key === "Enter") open(row);
              }}
              className="group relative flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 outline-none transition-colors hover:bg-state-hover focus-visible:bg-state-hover"
            >
              <span className="shrink-0 font-mono text-[13px] text-muted-foreground">
                {MARKER[row.kind]}
                {row.iid}
              </span>
              <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={row.title}>
                {row.title}
              </span>
              {row.reason !== null ? (
                <span className={cn("hidden h-5 shrink-0 items-center whitespace-nowrap rounded px-1.5 text-xs sm:inline-flex", HOME_TONE[row.reason.tone])}>
                  {row.reason.text}
                </span>
              ) : (
                <span className="hidden shrink-0 items-center gap-1.5 sm:flex">
                  <LabelTags labels={row.labels} max={2} />
                </span>
              )}
              <Avatar username={row.author} size={18} />
              <span className="w-9 shrink-0 text-right text-xs text-muted-foreground/70" title={formatDateTime(row.updatedAt)}>
                {relativeTime(row.updatedAt).replace(" ago", "")}
              </span>
              <span className="absolute right-1.5 flex gap-0.5 rounded-md bg-background opacity-0 shadow-[0_0_0_1px_var(--border)] transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                <button
                  type="button"
                  className="h-7 rounded px-2 text-sm text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                  onClick={(event) => {
                    event.stopPropagation();
                    open(row);
                  }}
                >
                  Open
                </button>
                <button
                  type="button"
                  disabled={spawningKey !== null}
                  className="h-7 rounded px-2 text-sm text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:opacity-50"
                  title={row.kind === "mr" ? "Review with an agent" : "Send an agent to this issue"}
                  onClick={(event) => {
                    event.stopPropagation();
                    spawn(row.kind, row.project, row.iid);
                  }}
                >
                  {busy ? "…" : "⚡ Agent"}
                </button>
              </span>
            </div>
          );
        })}
        {rows.length > limit ? (
          <p className="px-2 pt-1 text-xs text-muted-foreground">and {rows.length - limit} more in the GitLab panel</p>
        ) : null}
      </>
    );
  const staleNote =
    error !== null ? <p className="text-xs text-muted-foreground">⚠️ {error} · showing the last loaded list</p> : null;

  if (settings.homeLayout === "sections") {
    const collapsed = (id: HomeGroup) => toggled[id] ?? settings.homeCollapsed.includes(id);
    return (
      <div className="flex flex-col gap-3">
        {heatmap}
        {staleNote}
        {visible.map(({ id, rows }) => {
          const closed = collapsed(id);
          return (
            <div key={id}>
              <button
                type="button"
                aria-expanded={!closed}
                onClick={() => setToggled((prev) => ({ ...prev, [id]: !closed }))}
                className="flex h-8 w-full items-center gap-2 rounded-md px-1.5 text-left transition-colors hover:bg-state-hover"
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={cn("shrink-0 text-muted-foreground transition-transform", closed && "-rotate-90")}>
                  <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                </svg>
                <span className="text-sm font-semibold text-foreground">{HOME_GROUPS[id].label}</span>
                <Counter>{rows.length}</Counter>
              </button>
              {closed ? null : <div className="pb-1 pl-[22px]">{list(id, rows)}</div>}
            </div>
          );
        })}
      </div>
    );
  }

  // Counters: until someone picks a tile, the most urgent non-empty group.
  const group = (picked !== null && visible.some((entry) => entry.id === picked) ? picked : null) ??
    visible.find((entry) => entry.rows.length > 0)?.id ??
    visible[0].id;
  const current = visible.find((entry) => entry.id === group) ?? visible[0];
  return (
    <div className="flex flex-col gap-3">
      {heatmap}
      <div
        className="grid gap-2"
        style={{ gridTemplateColumns: `repeat(${visible.length <= 5 ? visible.length : 3}, minmax(0, 1fr))` }}
        role="tablist"
        aria-label="Groups"
      >
        {visible.map(({ id, rows }) => {
          const on = id === group;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => setPicked(id)}
              className={cn(
                "flex min-w-0 flex-col items-start gap-0.5 rounded-[10px] px-3 py-2.5 text-left transition-colors",
                on
                  ? "bg-blue-600/[0.08] shadow-[inset_0_0_0_1.5px_rgb(37,99,235)] [.dark_&]:bg-blue-400/10 [.dark_&]:shadow-[inset_0_0_0_1.5px_rgb(96,165,250)]"
                  : cn(CARD, "hover:bg-state-hover"),
              )}
            >
              <span className="w-full truncate text-xs text-muted-foreground">
                {HOME_GROUPS[id].label}
              </span>
              <span className={cn("text-2xl font-bold leading-tight", rows.length === 0 ? "text-muted-foreground/60" : "text-foreground")}>
                {rows.length}
              </span>
            </button>
          );
        })}
      </div>
      {staleNote}
      <div className="flex flex-col">{list(current.id, current.rows)}</div>
    </div>
  );
}

function useGitlabWorkflowVisible({ projectId, environment }: ExperimentalThreadContextSegmentProps) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (environment === null) { setVisible(false); return; }
    setVisible(false);
    let cancelled = false;
    rpc.call("status", null).then(
      (result) => { if (!cancelled) setVisible(result.projects.some((project) => project.bbProjectId === projectId)); },
      () => { if (!cancelled) setVisible(false); },
    );
    return () => { cancelled = true; };
  }, [rpc, projectId, environment?.id]);
  return visible;
}

function GitlabWorkflowSummary() {
  return (
    <span className="inline-flex h-7 items-center gap-1.5 px-1 text-sm font-medium text-foreground">
      <Icon path={ICONS.branch} />
      GitLab
    </span>
  );
}

function GitlabWorkflowAction({ threadId, projectId, environment }: ExperimentalThreadContextSegmentProps) {
  const rpc = useRpc<typeof gitlabRpcContract>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [remote, setRemote] = useState<{
    branch: string;
    project: string | null;
    remoteHead: string | null;
    mergeRequestIid: number | null;
  } | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The checkout is read by this plugin's server with git, so the strip does
  // not depend on the bb--git plugin being on.
  const [local, setLocal] = useState<{ branch: string | null; headSha: string | null; dirty: boolean; aheadCount: number } | null>(null);
  const [localError, setLocalError] = useState(false);
  const environmentId = environment?.id ?? null;
  useEffect(() => {
    if (environmentId === null) { setLocal(null); return; }
    let cancelled = false;
    const refresh = () => {
      rpc.call("branchState", { environmentId }).then(
        (result) => { if (!cancelled) { setLocal(result); setLocalError(false); } },
        () => { if (!cancelled) setLocalError(true); },
      );
    };
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [rpc, environmentId, attempt]);
  const branch = local?.branch ?? null;
  const localHead = local?.headSha ?? null;

  useEffect(() => {
    if (branch === null) { setRemote(null); return; }
    let cancelled = false;
    const refresh = () => {
      rpc.call("workflowForBranch", { projectId, branch }).then(
        (result) => {
          if (!cancelled) { setRemote({ branch, ...result }); setError(false); }
        },
        () => { if (!cancelled) setError(true); },
      );
    };
    refresh();
    const timer = window.setInterval(refresh, 20_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [rpc, projectId, branch, localHead, attempt]);

  const branchChip = branch !== null ? (
    <span className="max-w-[200px] truncate rounded bg-foreground/[0.07] px-1.5 py-px font-mono text-[13px] text-muted-foreground" title={branch}>
      {branch}
    </span>
  ) : null;
  const state = (dot: string, text: string) => (
    <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-sm text-muted-foreground">
      <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dot)} />
      <span className="truncate">{text}</span>
    </span>
  );
  const retry = <SecondaryButton onClick={() => { setError(false); setLocalError(false); setAttempt((value) => value + 1); }}>Retry</SecondaryButton>;
  const row = (...children: React.ReactNode[]) => (
    <span className="flex min-w-0 items-center gap-2.5 font-sans">{branchChip}{children}</span>
  );
  if (localError) return row(state("bg-red-500", "Can't read the checkout"), retry);
  if (error) return row(state("bg-red-500", "Can't reach GitLab · check VPN"), retry);
  if (local !== null && branch === null) return row(state("bg-stone-400", "No branch checked out"));
  if (remote !== null && remote.branch === branch && remote.project === null) {
    return row(state("bg-stone-400", "This project is not tracked in GitLab"));
  }
  if (local === null || branch === null || remote?.branch !== branch || remote.project === null) {
    return (
      <span className="flex min-w-0 items-center gap-2.5 font-sans">
        {branchChip}
        <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground"><Spinner /> Checking branch…</span>
      </span>
    );
  }
  const stage = workflowStage({
    dirty: local.dirty,
    localHead,
    remoteHead: remote.remoteHead,
    aheadOfBase: local.aheadCount,
    mergeRequestIid: remote.mergeRequestIid,
  });
  const labels = {
    commit: "Commit",
    push: "Push…",
    "create-mr": "Create MR",
    "open-mr": "Open MR",
    idle: "Done",
  } as const;
  const prompt = stage === "commit"
    ? `Review the changes on branch ${branch} and make a meaningful commit. Do not include files that belong to someone else or are unrelated to the task.`
    : stage === "push"
      ? `Prepare to push branch ${branch} to GitLab. Before git push, show the current branch, git status and how it differs from the remote branch, then ask me "push?". Do not push until I answer.`
      : `Create a merge request for branch ${branch} in GitLab. First check its state, the target branch, and that no merge request exists yet.`;
  const onClick = async () => {
    if (stage === "open-mr" && remote.mergeRequestIid !== null) {
      navigate.toPluginPanel(PANEL_PATH, {
        subPath: `merge_requests/${remote.project}/${remote.mergeRequestIid}`,
      });
      return;
    }
    if (stage === "idle" || busy) return;
    setBusy(true);
    try {
      await sdk.threads.send({ threadId, input: [{ type: "text", text: prompt, mentions: [] }], mode: "auto" });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const reason = {
    commit: state("bg-amber-500", "Uncommitted changes"),
    push: state("bg-amber-500", remote.remoteHead === null ? "Branch is not on GitLab yet" : "Commits not pushed"),
    "create-mr": state("bg-blue-500", "Pushed · no merge request"),
    "open-mr": state("bg-emerald-500", "Merge request open"),
    idle: state("bg-emerald-500", "Up to date"),
  }[stage];
  const focus = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500";
  return (
    <span className="flex min-w-0 items-center gap-2.5 font-sans">
      {branchChip}
      {remote.mergeRequestIid !== null ? <Tag color="gray" className="font-mono">!{remote.mergeRequestIid}</Tag> : null}
      {reason}
      {stage === "idle" ? (
        remote.mergeRequestIid !== null ? (
          <GhostButton
            className={focus}
            onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: `merge_requests/${remote.project}/${remote.mergeRequestIid}` })}
          >
            Open MR
          </GhostButton>
        ) : null
      ) : stage === "open-mr" ? (
        <SecondaryButton className={focus} onClick={onClick}>Open MR</SecondaryButton>
      ) : (
        <PrimaryButton className={focus} disabled={busy} onClick={onClick}>{labels[stage]}</PrimaryButton>
      )}
    </span>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadContextSegment({
    id: "gitlab-workflow",
    title: "GitLab workflow",
    group: "0_gitlab",
    summary: GitlabWorkflowSummary,
    action: GitlabWorkflowAction,
    useVisible: useGitlabWorkflowVisible,
  });
  app.slots.navPanel({
    id: "gitlab-ui",
    title: "GitLab Interface",
    icon: "GitBranch",
    path: PANEL_PATH,
    component: GitlabPanel,
    headerContent: PanelHeader,
  });
  app.slots.homepageSection({
    id: "gitlab-ui-dashboard",
    title: "GitLab",
    component: (props: PluginHomepageSectionProps) => (
      <ViewerScope>
        <HomeDashboard {...props} />
      </ViewerScope>
    ),
  });
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "merge-request",
    title: "Merge request",
    icon: "GitMerge",
    component: (props: ExperimentalThreadTabProps) => (
      <ViewerScope>
        <MergeRequestPanelTab {...props} />
      </ViewerScope>
    ),
    run: ({ experimental_panel }) => {
      experimental_panel.openTab({
        tab: { id: "merge-request", context: { kind: "thread" }, availability: "action" },
      });
    },
  });
});
