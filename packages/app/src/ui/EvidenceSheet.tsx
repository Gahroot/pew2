/**
 * Evidence for one piece of Play work: what each job left, labelled by who
 * says so (observed = git or the runner saw it; claimed = only the coder's
 * report), and its artifacts — screenshots inline, text reports readable,
 * recordings and other files handed to the share sheet.
 *
 * Bytes come over `play.artifact`, one file per request, answered to this
 * phone only (`playController.loadArtifact`). Pictures and reports are fetched
 * as the sheet opens; anything else waits for a tap, since a recording can be
 * megabytes over a relay.
 *
 * Verifying is the Work card's button, not this sheet's: this is for looking.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Image } from "expo-image";
import Ionicons from "@expo/vector-icons/Ionicons";
import { theme } from "../theme";
import { haptics } from "./haptics";
import { Sheet } from "./Sheet";
import { ImageViewer } from "./ImageViewer";
import { shareArtifact } from "./artifactFile";
import { previewLinks } from "../voice/artifactChunks";
import {
  artifactShow,
  artifactsByJob,
  base64Bytes,
  dataUri,
  evidenceItems,
  evidenceLines,
  reportText,
  stageOf,
  utf8,
  type ArtifactEntry,
  type Basis,
  type PlayArtifact,
  type PlayObjective,
  type Tone,
} from "../voice/playStore";

interface Props {
  visible: boolean;
  objective?: PlayObjective;
  artifacts: Record<string, ArtifactEntry>;
  /** Artifacts Pew asked to show: fetched first, whatever their type. */
  highlight?: readonly string[];
  onLoad: (artifactId: string) => void;
  onClose: () => void;
}

const TONE: Record<Tone, string> = {
  accent: theme.color.accent,
  danger: theme.color.danger,
  success: theme.color.success,
  dim: theme.color.textDim,
  attention: theme.color.attention,
};

const BASIS: Record<Basis, { label: string; color: string }> = {
  observed: { label: "Observed", color: theme.color.success },
  claimed: { label: "Claimed", color: theme.color.attention },
};

/** Fetched without a tap as the sheet opens. */
const AUTO_LOAD = 8;

function BasisTag({ basis }: { basis: Basis }) {
  const b = BASIS[basis];
  return (
    <View style={[styles.tag, { backgroundColor: b.color + "22" }]}>
      <Text style={[styles.tagText, { color: b.color }]}>{b.label}</Text>
    </View>
  );
}

function SmallButton({
  label,
  icon,
  onPress,
}: {
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
      onPress={() => {
        haptics.tap();
        onPress();
      }}
    >
      <Ionicons name={icon} size={16} color={theme.color.text} />
      <Text style={styles.smallBtnText}>{label}</Text>
    </Pressable>
  );
}

function ReportBody({ data }: { data: string }) {
  const [all, setAll] = useState(false);
  const report = useMemo(() => reportText(data), [data]);
  return (
    <View style={styles.stack}>
      <Text style={styles.report} numberOfLines={all ? undefined : 14} selectable>
        {report.text}
      </Text>
      {report.truncated && all ? (
        <Text style={styles.dim}>Only the start of this report is shown.</Text>
      ) : null}
      <Pressable accessibilityRole="button" onPress={() => setAll((v) => !v)} style={styles.more}>
        <Text style={styles.moreText}>{all ? "Show less" : "Show all"}</Text>
      </Pressable>
    </View>
  );
}

/** A preview artifact: its web links (http/https only), each opening in the browser. */
function PreviewLinks({ data }: { data: string }) {
  const links = useMemo(() => {
    try {
      return previewLinks(utf8(base64Bytes(data)));
    } catch {
      return [];
    }
  }, [data]);
  const [error, setError] = useState<string | undefined>(undefined);
  if (links.length === 0) return <Text style={styles.dim}>This preview has no web link.</Text>;
  return (
    <View style={styles.stack}>
      {links.map((url) => (
        <Pressable
          key={url}
          accessibilityRole="link"
          accessibilityLabel={`Open ${url}`}
          onPress={() => {
            setError(undefined);
            Linking.openURL(url).catch(() => setError("Couldn't open that link."));
          }}
          style={({ pressed }) => [styles.link, pressed && { opacity: 0.7 }]}
        >
          <Ionicons name="open-outline" size={16} color={theme.color.accent} />
          <Text style={styles.linkText} numberOfLines={2}>
            {url}
          </Text>
        </Pressable>
      ))}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

function ArtifactRow({
  artifact,
  entry,
  onLoad,
}: {
  artifact: PlayArtifact;
  entry?: ArtifactEntry;
  onLoad: (id: string) => void;
}) {
  const [viewing, setViewing] = useState(false);
  const [shareError, setShareError] = useState<string | undefined>(undefined);
  const show = artifactShow(artifact, entry?.status === "ok" ? entry.mimeType : undefined);
  const icon: keyof typeof Ionicons.glyphMap =
    show === "image"
      ? "image-outline"
      : show === "video"
        ? "videocam-outline"
        : show === "text"
          ? "document-text-outline"
          : show === "link"
            ? "link-outline"
            : "document-outline";
  const share = async (file: { mimeType: string; data: string }) => {
    setShareError(undefined);
    const result = await shareArtifact({ name: artifact.name, ...file });
    if (result.status === "error") setShareError(result.message);
  };
  return (
    <View style={styles.artifact}>
      <View style={styles.artifactHead}>
        <Ionicons name={icon} size={16} color={theme.color.textDim} />
        <Text style={styles.artifactName} numberOfLines={1}>
          {artifact.name}
        </Text>
        <Text style={styles.dim}>{artifact.kind}</Text>
      </View>
      {entry === undefined ? (
        <SmallButton
          icon="download-outline"
          label={show === "video" ? "Get recording" : "Get file"}
          onPress={() => onLoad(artifact.artifactId)}
        />
      ) : entry.status === "loading" ? (
        <View style={styles.row}>
          <ActivityIndicator color={theme.color.text} />
          <Text style={styles.dim}>Fetching from your computer…</Text>
        </View>
      ) : entry.status === "failed" ? (
        <View style={styles.stack}>
          <Text style={styles.error}>{entry.error}</Text>
          <SmallButton
            icon="refresh"
            label="Try again"
            onPress={() => onLoad(artifact.artifactId)}
          />
        </View>
      ) : show === "image" ? (
        <>
          <Pressable
            accessibilityRole="imagebutton"
            accessibilityLabel={`${artifact.name}. Opens full size`}
            onPress={() => setViewing(true)}
          >
            <Image
              source={{ uri: dataUri(entry.mimeType, entry.data) }}
              style={styles.image}
              contentFit="contain"
              accessibilityIgnoresInvertColors
            />
          </Pressable>
          {viewing ? (
            <ImageViewer
              image={{
                src: dataUri(entry.mimeType, entry.data),
                mimeType: entry.mimeType,
                alt: artifact.name,
              }}
              resolvedSrc={dataUri(entry.mimeType, entry.data)}
              visible
              onClose={() => setViewing(false)}
            />
          ) : null}
        </>
      ) : show === "text" ? (
        <ReportBody data={entry.data} />
      ) : show === "link" ? (
        <PreviewLinks data={entry.data} />
      ) : (
        <View style={styles.stack}>
          <Text style={styles.dim}>
            {show === "video"
              ? "Recordings open from the share sheet: save to Files or Photos, or play it there."
              : "Open it from the share sheet."}
          </Text>
          <SmallButton
            icon="share-outline"
            label="Save or share"
            onPress={() => void share(entry)}
          />
        </View>
      )}
      {shareError ? <Text style={styles.error}>{shareError}</Text> : null}
    </View>
  );
}

export function EvidenceSheet({
  visible,
  objective,
  artifacts,
  highlight,
  onLoad,
  onClose,
}: Props) {
  // Pictures and reports (and whatever Pew pointed at) are fetched on open.
  const wanted = useMemo(() => {
    if (!objective) return [];
    const first = objective.artifacts.filter((a) => highlight?.includes(a.artifactId));
    const light = objective.artifacts.filter((a) => {
      const show = artifactShow(a);
      return show === "image" || show === "text" || show === "link";
    });
    return [...new Set([...first, ...light].map((a) => a.artifactId))].slice(0, AUTO_LOAD);
  }, [objective, highlight]);
  // Asked once per opening: an evicted file is fetched again next time, never in a loop.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (!visible) {
      asked.current.clear();
      return;
    }
    for (const id of wanted) {
      if (artifacts[id] !== undefined || asked.current.has(id)) continue;
      asked.current.add(id);
      onLoad(id);
    }
  }, [visible, wanted, artifacts, onLoad]);

  const stage = objective ? stageOf(objective) : undefined;
  const groups = objective ? artifactsByJob(objective) : [];
  return (
    <Sheet visible={visible} title="Evidence" onClose={onClose} tall>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {!objective ? (
          <Text style={styles.dim}>That work is no longer on your computer's list.</Text>
        ) : (
          <>
            <View style={styles.stack}>
              <Text style={styles.title}>{objective.title}</Text>
              {stage ? (
                <Text style={[styles.stage, { color: TONE[stage.tone] }]}>{stage.label}</Text>
              ) : null}
              <Text style={styles.dim}>
                Observed: git or the test runner saw it on your computer. Claimed: only the coder
                says so. Nothing is verified until you verify it.
              </Text>
            </View>
            {groups.map((group) => {
              const job = group.jobId
                ? objective.jobs.find((j) => j.jobId === group.jobId)
                : undefined;
              const lines = job ? evidenceLines(job) : [];
              const items = job ? evidenceItems(job) : [];
              if (job && lines.length === 0 && group.artifacts.length === 0) return null;
              return (
                <View key={group.jobId ?? "other"} style={styles.card}>
                  <Text style={styles.jobTitle}>{job ? job.title : "Other evidence"}</Text>
                  {job ? (
                    <Text
                      style={styles.dim}
                    >{`${job.project} · ${job.state.replace(/_/g, " ")}`}</Text>
                  ) : null}
                  {lines.map((line) => (
                    <View key={line.text} style={styles.line}>
                      <BasisTag basis={line.basis} />
                      <Text
                        style={[
                          styles.lineText,
                          { color: line.tone === "dim" ? theme.color.text : TONE[line.tone] },
                        ]}
                      >
                        {line.text}
                      </Text>
                    </View>
                  ))}
                  {items.map((item) => (
                    <View key={item.key} style={styles.line}>
                      <BasisTag basis={item.basis} />
                      <View style={styles.itemBody}>
                        <Text style={styles.itemText}>
                          {`${item.label} — `}
                          <Text
                            style={{
                              color: item.tone === "dim" ? theme.color.textDim : TONE[item.tone],
                            }}
                          >
                            {item.result}
                          </Text>
                        </Text>
                        {item.note ? <Text style={styles.note}>{item.note}</Text> : null}
                      </View>
                    </View>
                  ))}
                  {job?.evidence?.risks.map((r) => (
                    <Text key={`r-${r}`} style={styles.note}>{`Risk: ${r}`}</Text>
                  ))}
                  {job?.evidence?.blockers.map((b) => (
                    <Text
                      key={`b-${b}`}
                      style={[styles.note, { color: theme.color.attention }]}
                    >{`Blocker: ${b}`}</Text>
                  ))}
                  {group.artifacts.map((a) => (
                    <ArtifactRow
                      key={a.artifactId}
                      artifact={a}
                      entry={artifacts[a.artifactId]}
                      onLoad={onLoad}
                    />
                  ))}
                </View>
              );
            })}
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  scrollContent: { gap: theme.space(4), paddingBottom: theme.space(6) },
  stack: { gap: theme.space(2) },
  row: { flexDirection: "row", alignItems: "center", gap: theme.space(2) },
  link: { flexDirection: "row", alignItems: "center", gap: theme.space(2), minHeight: 44 },
  linkText: { flex: 1, color: theme.color.accent, fontSize: theme.font.small + 1 },
  title: { color: theme.color.text, fontSize: theme.font.title, fontWeight: "600" },
  stage: { fontSize: theme.font.small, fontWeight: "700" },
  dim: { color: theme.color.textDim, fontSize: theme.font.small },
  error: { color: theme.color.danger, fontSize: theme.font.small },
  card: {
    gap: theme.space(2),
    padding: theme.space(3),
    borderRadius: theme.radius.lg,
    backgroundColor: theme.color.surface,
  },
  jobTitle: { color: theme.color.text, fontSize: theme.font.body, fontWeight: "600" },
  line: { flexDirection: "row", alignItems: "flex-start", gap: theme.space(2) },
  lineText: { flex: 1, fontSize: theme.font.small + 1, lineHeight: 20 },
  /** A criterion or check row: no flex, it sits in a column (`itemBody`). */
  itemBody: { flex: 1, gap: 2 },
  itemText: { color: theme.color.text, fontSize: theme.font.small + 1, lineHeight: 20 },
  tag: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: theme.radius.pill, marginTop: 1 },
  tagText: { fontSize: theme.font.tiny, fontWeight: "700", textTransform: "uppercase" },
  note: { color: theme.color.textDim, fontSize: theme.font.small },
  artifact: {
    gap: theme.space(2),
    paddingTop: theme.space(2),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.color.border,
  },
  artifactHead: { flexDirection: "row", alignItems: "center", gap: 6 },
  artifactName: {
    flex: 1,
    color: theme.color.text,
    fontSize: theme.font.small + 1,
    fontWeight: "600",
  },
  image: {
    width: "100%",
    aspectRatio: 16 / 10,
    borderRadius: theme.radius.md,
    backgroundColor: theme.color.surfacePressed,
  },
  report: {
    color: theme.color.text,
    fontSize: theme.font.small,
    lineHeight: 19,
    fontFamily: "Menlo",
    padding: theme.space(2),
    borderRadius: theme.radius.sm,
    backgroundColor: theme.color.surfacePressed,
  },
  more: { alignSelf: "flex-start", minHeight: theme.size.touch, justifyContent: "center" },
  moreText: { color: theme.color.accent, fontSize: theme.font.small, fontWeight: "600" },
  smallBtn: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: theme.size.touch,
    paddingHorizontal: theme.space(3),
    borderRadius: theme.radius.pill,
    backgroundColor: theme.color.surfacePressed,
  },
  smallBtnText: { color: theme.color.text, fontSize: theme.font.small, fontWeight: "700" },
  pressed: { opacity: 0.7 },
});
