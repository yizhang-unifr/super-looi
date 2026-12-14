import { effect, safeAreaInsets, Scroll, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { formatDate, t } from "../i18n";
import type { createAppStore, WorkspaceFileListItem } from "../store";
import { ActionButton } from "./Controls";

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isMarkdownFile(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

function WorkspaceFileRow(props: {
  item: WorkspaceFileListItem;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={`workspace-file-row-${props.item.virtualPath}`}
      selected={props.selected}
      onPress={props.onPress}
      class={
        props.selected
          ? "w-full rounded-xl border border-ring bg-card px-3 py-2.5 gap-1 items-start"
          : "w-full rounded-xl border border-transparent bg-transparent px-3 py-2.5 gap-1 items-start hover:bg-muted active:bg-muted"
      }
    >
      <View class="w-full flex-row items-center justify-between gap-2">
        <Text
          class="flex-1 min-w-0 text-foreground text-sm font-medium"
          style={{ numberOfLines: 1 }}
        >
          {props.item.name}
        </Text>
        <Text
          class="text-muted-foreground text-xs shrink-0"
          style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
        >
          {formatFileSize(props.item.sizeBytes)}
        </Text>
      </View>
      <View class="w-full flex-row items-center justify-between gap-2">
        <Text
          class="flex-1 min-w-0 text-muted-foreground text-xs font-mono"
          style={{ numberOfLines: 1 }}
        >
          {props.item.root === "exports"
            ? `${t("workspaceFilesRootExports")} · ${props.item.virtualPath.replace(/^\/home\/exports\//, "")}`
            : props.item.virtualPath.replace(/^\/workspace\//, "")}
        </Text>
        <If when={props.item.modifiedAtMs > 0}>
          <Text
            class="text-muted-foreground text-xs shrink-0"
            style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
          >
            {formatDate(new Date(props.item.modifiedAtMs).toISOString())}
          </Text>
        </If>
      </View>
    </Button>
  );
}

/** Landscape master-detail workspace file browser with inline Markdown/text preview and iOS Share / Files App sync. */
export function WorkspaceFilesView(props: {
  active?: boolean;
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
}) {
  const insets = safeAreaInsets();
  const rightPadding = () => props.rightInset?.() ?? 0;
  const files = () => props.store.workspaceFiles();
  const preview = () => props.store.selectedWorkspaceFile();
  const syncInfo = () => props.store.workspaceFilesSyncInfo();

  let wasActive = false;
  effect(() => {
    const isActive = Boolean(props.active);
    if (isActive && !wasActive) {
      props.store.refreshWorkspaceFiles(true);
    }
    wasActive = isActive;
  });

  return (
    <View class="flex-1 min-h-0 flex-row bg-background">
      {/* Left rail: workspace & exported files list */}
      <View
        class="min-h-0 border-r border-border bg-background shrink-0"
        style={{ width: 280 }}
      >
        <View class="min-h-11 px-4 flex-row items-center justify-between gap-2 border-b border-border shrink-0">
          <Text class="text-foreground text-sm font-semibold" role="header">
            {t("workspaceFilesTitle")}
          </Text>
          <Text
            class="text-muted-foreground text-xs"
            style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
          >
            {t("workspaceFilesCount", { count: files().length })}
          </Text>
        </View>
        <If when={Boolean(syncInfo()?.supported)}>
          <View class="px-4 py-1.5 border-b border-border bg-muted flex-row items-center justify-between gap-2 shrink-0">
            <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
              {t("workspaceFilesSyncedBadge")}
            </Text>
            <Text class="text-muted-foreground text-xs font-mono shrink-0">
              Super LOOI
            </Text>
          </View>
        </If>
        <If
          when={files().length > 0}
          else={
            <View class="flex-1 items-center justify-center px-5">
              <Text class="text-muted-foreground text-sm text-center">
                {t("workspaceFilesEmpty")}
              </Text>
            </View>
          }
        >
          <Scroll
            testID="workspace-files-list"
            class="flex-1 min-h-0"
            contentClass="px-2.5 py-2 gap-1.5"
            contentStyle={{ paddingBottom: Math.max(12, insets().bottom) }}
          >
            <Each of={files()} key={(item) => item.virtualPath}>
              {(item) => (
                <WorkspaceFileRow
                  item={item()}
                  selected={preview()?.virtualPath === item().virtualPath}
                  onPress={() => props.store.selectWorkspaceFile(item().virtualPath)}
                />
              )}
            </Each>
          </Scroll>
        </If>
      </View>

      {/* Right pane: file preview + Share / AirDrop & Copy actions */}
      <View
        class="flex-1 min-w-0 min-h-0 bg-background"
        style={{ paddingRight: rightPadding() }}
      >
        <If
          when={Boolean(preview())}
          else={
            <View class="flex-1 items-center justify-center px-6">
              <Text class="text-muted-foreground text-sm text-center">
                {t("workspaceFileSelectHint")}
              </Text>
            </View>
          }
        >
          <View class="flex-1 min-h-0">
            <View class="min-h-12 px-4 py-2 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text
                  class="text-foreground text-sm font-semibold"
                  style={{ numberOfLines: 1 }}
                >
                  {preview()?.name ?? ""}
                </Text>
                <Text
                  class="text-muted-foreground text-xs font-mono"
                  style={{ numberOfLines: 1 }}
                >
                  {preview()
                    ? `${preview()!.virtualPath} · ${formatFileSize(preview()!.sizeBytes)}`
                    : ""}
                </Text>
              </View>
              <View class="flex-row items-center gap-2 shrink-0">
                <If when={!preview()?.isBinary && Boolean(preview()?.content)}>
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="workspace-file-copy-btn"
                    label={t("workspaceFileCopyBtn")}
                    onPress={() => void props.store.copyWorkspaceFileContent()}
                  />
                </If>
                <ActionButton
                  compact
                  kind="primary"
                  testID="workspace-file-share-btn"
                  busy={props.store.workspaceFileSharing()}
                  disabled={props.store.workspaceFileSharing()}
                  label={
                    props.store.workspaceFileSharing()
                      ? t("workspaceFileSharingBtn")
                      : t("workspaceFileShareBtn")
                  }
                  onPress={() => {
                    const current = preview();
                    if (current) void props.store.shareWorkspaceFile(current.virtualPath);
                  }}
                />
              </View>
            </View>

            <If when={Boolean(preview()?.truncated)}>
              <View class="px-4 py-1.5 border-b border-border bg-muted shrink-0">
                <Text class="text-muted-foreground text-xs">
                  {t("workspaceFileTruncatedNotice")}
                </Text>
              </View>
            </If>

            <If
              when={!preview()?.isBinary}
              else={
                <View class="flex-1 items-center justify-center px-6">
                  <Text class="text-muted-foreground text-sm text-center">
                    {t("workspaceFileBinaryNotice")}
                  </Text>
                </View>
              }
            >
              <Scroll
                testID="workspace-file-preview-scroll"
                class="flex-1 min-h-0"
                contentClass="px-5 py-4"
                contentStyle={{ paddingBottom: Math.max(20, insets().bottom + 12) }}
              >
                <If
                  when={isMarkdownFile(preview()?.name ?? "")}
                  else={
                    <View selectable={true}>
                      <Text
                        class="text-foreground text-xs font-mono"
                        style={{ lineHeight: 20 }}
                      >
                        {preview()?.content ?? ""}
                      </Text>
                    </View>
                  }
                >
                  <TextView
                    markdown={preview()?.content ?? ""}
                    selectable={true}
                    links="open"
                    class="text-foreground text-sm"
                  />
                </If>
              </Scroll>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}
