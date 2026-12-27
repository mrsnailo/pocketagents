package com.pocketagents.ui.projects.detail

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.AgentItem
import com.pocketagents.ui.components.PaButtonKind

/**
 * The rename / archive / delete sheet for one chat. It sits at the activity root so the
 * project's Chats tab and the chat screen's own list open the same flow.
 */
@Composable
fun ChatActionsHost(viewModel: ProjectDetailViewModel, state: ProjectDetailUiState, agents: List<AgentItem>) {
    val actions = state.chatActions ?: return
    val chat = actions.chat
    val title = chat.displayTitle()
    DetailSheet(onDismiss = viewModel::closeChatActions) {
        when (actions.step) {
            ChatStep.MENU -> {
                SheetTitle(title)
                val agent = agents.firstOrNull { it.id == chat.agentId }?.name
                val line = listOfNotNull(agent, ProjectDetailFormat.chatMeta(chat).takeIf { it.isNotBlank() }).joinToString(" · ")
                if (line.isNotBlank()) NoteText(line, small = true)
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    SheetAction(R.drawable.ms_edit, "Rename", 0, 3, viewModel::startRename, enabled = !actions.working)
                    if (chat.archived) {
                        SheetAction(R.drawable.ms_unarchive, "Unarchive", 1, 3, viewModel::toggleArchive, supporting = "Shows it in the chat list again", enabled = !actions.working)
                    } else {
                        SheetAction(R.drawable.ms_archive, "Archive", 1, 3, viewModel::toggleArchive, supporting = "Hides it from the list. Nothing is deleted.", enabled = !actions.working)
                    }
                    SheetAction(R.drawable.ms_delete, "Delete", 2, 3, viewModel::startDelete, danger = true, enabled = !actions.working)
                }
            }
            ChatStep.RENAME -> {
                var name by rememberSaveable(chat.id) { mutableStateOf(chat.title) }
                SheetTitle("Rename chat")
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it.take(ProjectDetailViewModel.MAX_TITLE_CHARS) },
                    label = { Text("Name") },
                    singleLine = true,
                    isError = actions.error != null,
                    supportingText = actions.error?.let { message -> { Text(message) } },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { viewModel.renameChat(name) }),
                    modifier = Modifier.fillMaxWidth(),
                )
                SheetButtons(
                    confirmLabel = if (actions.working) "Saving…" else "Save",
                    confirmEnabled = !actions.working && name.isNotBlank(),
                    kind = PaButtonKind.FILLED,
                    onConfirm = { viewModel.renameChat(name) },
                    onDismiss = viewModel::closeChatActions,
                )
            }
            ChatStep.DELETE -> {
                SheetTitle("Delete “$title”?")
                val loss = actions.preview?.chats?.firstOrNull { it.sessionId == chat.id }
                Text(
                    when {
                        actions.error != null -> actions.error
                        loss == null -> "Checking what this would delete…"
                        else -> ProjectDetailFormat.chatLoss(loss)
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = if (actions.error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
                SheetButtons(
                    confirmLabel = if (actions.working) "Deleting…" else "Delete",
                    confirmEnabled = loss != null && !loss.busy && !actions.working,
                    onConfirm = viewModel::confirmDelete,
                    onDismiss = viewModel::closeChatActions,
                )
            }
        }
    }
}
