package com.pocketagents.ui.projects.detail

import androidx.compose.foundation.BorderStroke
import com.pocketagents.ui.theme.PaIconSize
import com.pocketagents.ui.theme.PaType
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.R
import com.pocketagents.ui.AgentItem
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.projects.BranchesFormat
import com.pocketagents.ui.projects.ClearPlan
import com.pocketagents.ui.projects.ProjectGitState
import com.pocketagents.ui.projects.SessionWork
import com.pocketagents.ui.theme.JetBrainsMonoFamily
import com.pocketagents.ui.theme.LocalPaColors
import com.pocketagents.ui.theme.PaFull

/**
 * The Branches tab of a project (R1b): one card per chat branch with what it holds, the
 * live-worktree limit, and "Clear finished and idle". The runtime owns every number here.
 */
internal fun LazyListScope.branchesItems(
    projectName: String,
    isGit: Boolean,
    gitState: ProjectGitState?,
    connected: Boolean,
    chats: Map<String, ProjectChat>,
    agents: List<AgentItem>,
    finishing: Set<String>,
    now: Long,
    onClear: () -> Unit,
    onDiscard: (SessionWork) -> Unit,
    onOpenChat: (SessionWork) -> Unit,
    onChanges: (SessionWork) -> Unit,
    onMerge: (SessionWork) -> Unit,
) {
    if (!isGit || (gitState != null && !gitState.isRepo)) {
        item(key = "branches-nogit") {
            DetailEmpty(
                "No branches",
                if (gitState?.localMissing == true) "The local copy of $projectName was deleted, so it has no branches on this phone."
                else "Branches need a git project. Chats in $projectName edit its files directly.",
                R.drawable.ms_fork_right,
            )
        }
        return
    }
    if (gitState == null) {
        item(key = "branches-loading") {
            NoteText(
                if (connected) "Reading branches…" else "Starting your agents to read this project's branches…",
                modifier = Modifier.padding(top = 20.dp),
            )
        }
        return
    }
    item(key = "branches-limit") { LimitCard(gitState.liveWorktrees, gitState.maxLiveWorktrees, onClear) }
    val list = BranchesFormat.sorted(gitState.sessions)
    if (list.isEmpty()) {
        item(key = "branches-empty") {
            DetailEmpty("No chat branches", "When an agent edits files in $projectName, its branch shows up here.")
        }
        return
    }
    items(list, key = { "branch:${it.sessionId}" }) { work ->
        BranchCard(
            work = work,
            owner = BranchesFormat.owner(chats[work.sessionId]?.title, agents.firstOrNull { it.id == work.agentId }?.name),
            busy = work.sessionId in finishing,
            now = now,
            onDiscard = { onDiscard(work) },
            onOpenChat = { onOpenChat(work) },
            onChanges = { onChanges(work) },
            onMerge = { onMerge(work) },
        )
    }
}

@Composable
private fun LimitCard(live: Int, max: Int, onClear: () -> Unit) {
    val full = live >= max
    Surface(
        shape = RoundedCornerShape(20.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(BranchesFormat.limitLine(live, max), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurface)
            LinearProgressIndicator(
                progress = { (live.toFloat() / max).coerceIn(0f, 1f) },
                color = if (full) LocalPaColors.current.ask else MaterialTheme.colorScheme.primary,
                trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                strokeCap = StrokeCap.Round,
                gapSize = 0.dp,
                drawStopIndicator = {},
                modifier = Modifier.fillMaxWidth().height(8.dp).clip(PaFull).semantics { contentDescription = "Live worktrees" },
            )
            Text(BranchesFormat.limitHelp(max), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            PaButton(
                label = "Clear finished and idle", onClick = onClear, kind = PaButtonKind.TONAL, height = 48.dp,
                leadingIcon = { Icon(painterResource(R.drawable.ms_cleaning_services), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)) },
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BranchCard(
    work: SessionWork,
    owner: String,
    busy: Boolean,
    now: Long,
    onDiscard: () -> Unit,
    onOpenChat: () -> Unit,
    onChanges: () -> Unit,
    onMerge: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(20.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
    ) {
        Column(Modifier.padding(start = 16.dp, end = 8.dp, top = 14.dp, bottom = 6.dp)) {
            Row(
                Modifier.padding(end = 8.dp).semantics(mergeDescendants = true) { contentDescription = "Branch ${work.branch}" },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(painterResource(R.drawable.ms_fork_right), contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(PaIconSize.Inline))
                Text(
                    work.branch,
                    style = MaterialTheme.typography.bodyMedium.copy(fontFamily = JetBrainsMonoFamily, fontSize = PaType.bodySmall.fontSize),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.MiddleEllipsis,
                )
            }
            Spacer(Modifier.height(4.dp))
            Text(owner, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(end = 8.dp))
            Text(BranchesFormat.stats(work), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(end = 8.dp))
            Text(BranchesFormat.activity(work, now), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(end = 8.dp))
            if (busy) {
                LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 8.dp, end = 8.dp).semantics { contentDescription = "Working on ${work.branch}" })
            }
            FlowRow(
                Modifier.fillMaxWidth().padding(top = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
                verticalArrangement = Arrangement.Center,
            ) {
                TextButton(
                    onClick = onDiscard,
                    enabled = !busy,
                    colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
                    modifier = Modifier.heightIn(min = 48.dp).semantics { contentDescription = "Discard ${work.branch}" },
                ) { Text("Discard") }
                Spacer(Modifier.weight(1f))
                TextButton(onClick = onOpenChat, modifier = Modifier.heightIn(min = 48.dp)) { Text("Open chat") }
                TextButton(onClick = onChanges, enabled = work.filesChanged > 0, modifier = Modifier.heightIn(min = 48.dp)) { Text("Changes") }
                PaButton(
                    label = "Keep", onClick = onMerge, kind = PaButtonKind.TONAL, height = 48.dp,
                    enabled = work.ahead > 0 && !busy,
                    modifier = Modifier.semantics { contentDescription = "Keep ${work.branch}" },
                )
            }
        }
    }
}

/** Confirms a discard and names what it loses. */
@Composable
internal fun DiscardBranchSheet(work: SessionWork, chatTitle: String?, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    DetailSheet(onDismiss) {
        SheetTitle("Discard this chat's changes?")
        Text(
            work.branch,
            style = MaterialTheme.typography.bodyMedium.copy(fontFamily = JetBrainsMonoFamily),
            color = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
        NoteText(BranchesFormat.discardBody(work, chatTitle))
        SheetButtons(confirmLabel = "Discard", onConfirm = onConfirm, onDismiss = onDismiss)
    }
}

/** "Clear finished and idle": shows exactly what the runtime would remove, then asks. */
@Composable
internal fun ClearBranchesSheet(plan: ClearPlan, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    DetailSheet(onDismiss) {
        val body = BranchesFormat.clearBody(plan)
        when {
            plan.loading -> {
                SheetTitle("Clear finished and idle?")
                NoteText("Checking what can be cleared…", modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                SheetButtons(confirmLabel = "Clear", onConfirm = {}, onDismiss = onDismiss, confirmEnabled = false, kind = PaButtonKind.FILLED)
            }
            plan.error != null -> {
                SheetTitle("Clear finished and idle?")
                Text(plan.error, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 4.dp))
                SheetButtons(confirmLabel = "Clear", onConfirm = {}, onDismiss = onDismiss, confirmEnabled = false, kind = PaButtonKind.FILLED, cancelLabel = "Close")
            }
            body == null -> {
                SheetTitle("Clear finished and idle?")
                NoteText(BranchesFormat.nothingToClear())
                Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.End) {
                    PaButton(label = "Close", onClick = onDismiss, kind = PaButtonKind.TONAL, height = 48.dp)
                }
            }
            else -> {
                SheetTitle("Clear finished and idle?")
                NoteText(body)
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = Color.Transparent,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        plan.removed.forEach { ClearLine("Remove ${it.branch}") }
                        plan.parked.forEach { ClearLine("Free the worktree of ${it.branch}") }
                    }
                }
                SheetButtons(
                    confirmLabel = if (plan.working) "Clearing…" else "Clear",
                    onConfirm = onConfirm,
                    onDismiss = onDismiss,
                    confirmEnabled = !plan.working,
                    kind = PaButtonKind.FILLED,
                )
            }
        }
    }
}

@Composable
private fun ClearLine(text: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Icon(painterResource(R.drawable.ms_info), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(PaIconSize.Inline))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurface, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}
