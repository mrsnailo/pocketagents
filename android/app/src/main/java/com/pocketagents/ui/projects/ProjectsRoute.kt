package com.pocketagents.ui.projects

import androidx.compose.runtime.Composable
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import com.pocketagents.ui.projects.transfer.ProjectTransferViewModel
import com.pocketagents.ui.projects.transfer.TransferUiState

/**
 * Projects destination. The view model lives at activity scope (MainActivity) so clone
 * progress keeps reaching the notification while the screen is closed or the app is in
 * the background.
 */
@Composable
fun ProjectsRoute(
    viewModel: ProjectsViewModel,
    state: ProjectsUiState,
    activeProjectId: String,
    onBack: () -> Unit,
    onSwitchProject: (String) -> Unit,
    onOpenProject: (String) -> Unit,
    transfer: ProjectTransferViewModel,
    transferState: TransferUiState,
) {
    LaunchedEffect(viewModel) { viewModel.refresh() }
    // The grant lasts as long as the activity, which is as long as the copy can run.
    val folderPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) transfer.importFolder(uri.toString(), viewModel.uiState.projects.map { it.name })
    }
    ProjectsScreen(
        uiState = state,
        activeProjectId = activeProjectId,
        onBack = onBack,
        onSwitchProject = { id ->
            onSwitchProject(id)
            viewModel.refreshGitState(id)
        },
        onOpenProject = onOpenProject,
        onOpenAddSheet = viewModel::openAddSheet,
        onCloseAddSheet = viewModel::closeAddSheet,
        onChooseMode = viewModel::chooseMode,
        onSearchGithub = viewModel::searchGithub,
        onCloneGithub = viewModel::cloneGithub,
        onCloneUrl = viewModel::cloneUrl,
        onCreateProject = viewModel::createProject,
        onCancelClone = viewModel::cancelClone,
        onDeleteLocal = viewModel::deleteLocal,
        onFinishSession = viewModel::finishSession,
        onPull = viewModel::pull,
        onPreviewPush = viewModel::previewPush,
        onConfirmPush = viewModel::confirmPush,
        onDismissPush = viewModel::dismissPush,
        onOpenChanges = viewModel::openChanges,
        onOpenChangedFile = viewModel::openChangedFile,
        onCloseChangedFile = viewModel::closeChangedFile,
        onCloseChanges = viewModel::closeChanges,
        onRefresh = viewModel::refresh,
        onNoticeConsumed = viewModel::consumeNotice,
        transfer = transferState,
        onImportFolder = { runCatching { folderPicker.launch(null) } },
        onCancelTransfer = transfer::cancel,
        onDismissTransferResult = transfer::dismissResult,
        onTransferNoticeConsumed = transfer::consumeNotice,
    )
}
