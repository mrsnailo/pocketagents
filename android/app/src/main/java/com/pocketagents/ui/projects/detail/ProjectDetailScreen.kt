package com.pocketagents.ui.projects.detail

import android.content.ClipData
import com.pocketagents.ui.theme.PaIconSize
import android.content.Context
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.pocketagents.R
import com.pocketagents.ui.AgentAvatarBadge
import com.pocketagents.ui.AgentItem
import com.pocketagents.ui.PROJECT_TYPE_GIT_REPO
import com.pocketagents.ui.PROJECT_TYPE_NOTES_ONLY
import com.pocketagents.ui.ProjectItem
import com.pocketagents.ui.avatarFor
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonGroup
import com.pocketagents.ui.components.PaButtonGroupOption
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaFilterChip
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.projects.ProjectGitState
import com.pocketagents.ui.projects.ProjectsFormat
import com.pocketagents.ui.projects.ProjectsUiState
import com.pocketagents.ui.projects.ProjectsViewModel
import com.pocketagents.ui.projects.SessionWork
import com.pocketagents.ui.projects.transfer.ProjectTransferViewModel
import com.pocketagents.ui.projects.transfer.TransferFormat
import com.pocketagents.ui.projects.transfer.TransferKind
import com.pocketagents.ui.projects.transfer.TransferMeter
import com.pocketagents.ui.projects.transfer.TransferPhase
import com.pocketagents.ui.projects.transfer.TransferProgressCard
import com.pocketagents.ui.projects.transfer.TransferResultCard
import com.pocketagents.ui.projects.transfer.TransferText
import com.pocketagents.ui.projects.transfer.TransferUiState
import com.pocketagents.ui.theme.PaFull
import com.pocketagents.ui.theme.groupItemShape
import java.io.File

/** Opens the Android share sheet for a file copied to the app cache. */
internal object FileSharing {
    const val AUTHORITY_SUFFIX = ".files"

    fun share(context: Context, ready: ShareReady): Boolean = try {
        val uri = FileProvider.getUriForFile(context, context.packageName + AUTHORITY_SUFFIX, File(ready.localPath))
        val send = Intent(Intent.ACTION_SEND)
            .setType(ready.mime)
            .putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newRawUri(ready.name, uri)
        context.startActivity(Intent.createChooser(send, "Share ${ready.name}"))
        true
    } catch (e: Exception) {
        false
    }
}

/**
 * One project (R1b): its files and its chats. Pushed from Projects; Back walks up the folder
 * tree, then returns to Projects. The view model lives at activity scope.
 */
@Composable
fun ProjectDetailRoute(
    viewModel: ProjectDetailViewModel,
    state: ProjectDetailUiState,
    projectId: String,
    project: ProjectItem?,
    gitState: ProjectGitState?,
    agents: List<AgentItem>,
    transfer: ProjectTransferViewModel,
    transferState: TransferUiState,
    onBack: () -> Unit,
    onOpenChat: (ProjectChat) -> Unit,
    projects: ProjectsViewModel,
    projectsState: ProjectsUiState,
    onOpenChanges: (SessionWork) -> Unit,
) {
    val context = LocalContext.current
    LaunchedEffect(projectId) { viewModel.open(projectId) }
    // Until the model has switched to this project, show it as loading rather than the last one.
    val shown = if (state.projectId == projectId) state else ProjectDetailUiState(projectId = projectId, filesLoading = true, noticeId = state.noticeId)
    BackHandler { if (!viewModel.navigateUp()) onBack() }

    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.noticeId) {
        val text = state.notice
        if (text != null) {
            viewModel.consumeNotice(state.noticeId)
            snackbar.showSnackbar(text)
        }
    }
    LaunchedEffect(state.shareReady?.id) {
        val ready = state.shareReady ?: return@LaunchedEffect
        viewModel.consumeShare(ready.id)
        if (!FileSharing.share(context, ready)) snackbar.showSnackbar("No app on this phone can receive ${ready.name}.")
    }

    // Merge, discard and clear report through the projects model.
    LaunchedEffect(projectsState.noticeId) {
        val text = projectsState.notice
        if (text != null) {
            projects.consumeNotice(projectsState.noticeId)
            snackbar.showSnackbar(text)
        }
    }
    LaunchedEffect(projectId, state.tab) {
        if (state.tab == ProjectTab.BRANCHES) projects.refreshGitState(projectId)
    }
    var discardFor by remember { mutableStateOf<SessionWork?>(null) }
    val chatsById = remember(shown.chats, shown.archivedChats) {
        (shown.chats.orEmpty() + shown.archivedChats.orEmpty()).associateBy { it.id }
    }
    LaunchedEffect(transferState.noticeId) {
        val text = transferState.notice
        if (text != null) {
            transfer.consumeNotice(transferState.noticeId)
            snackbar.showSnackbar(text)
        }
    }
    val projectName = project?.name ?: "Project"
    val projectType = project?.type ?: shown.projectType
    val holdsFiles = projectType.isNotBlank() && projectType != PROJECT_TYPE_NOTES_ONLY
    var projectMenu by remember { mutableStateOf(false) }
    var exportSheet by remember { mutableStateOf(false) }
    // Picked files go into the folder that was open when the picker was launched.
    var addInto by rememberSaveable { mutableStateOf("") }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) {
            transfer.addFiles(projectId, addInto, uris.map { it.toString() }, viewModel.uiState.files.orEmpty().map { it.path })
        }
    }
    val addFiles: () -> Unit = {
        addInto = if (shown.tab == ProjectTab.FILES && shown.query.isBlank()) shown.dir else ""
        runCatching { filePicker.launch(arrayOf("*/*")) }
    }
    val zipPicker = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
        if (uri != null) {
            exportSheet = true
            transfer.exportZip(projectId, projectName, uri.toString())
        }
    }
    val projectJob = transferState.job?.takeIf { it.projectId == projectId && it.kind != TransferKind.IMPORT_FOLDER }
    val projectResult = transferState.result?.takeIf { it.projectId == projectId && it.kind == TransferKind.ADD_FILES }
    val exportJob = projectJob?.takeIf { it.kind == TransferKind.EXPORT_ZIP }
    // The export sheet shows its own progress and closes when the zip is done or cancelled.
    var exportSeen by remember { mutableStateOf(false) }
    LaunchedEffect(exportJob != null) {
        if (exportJob != null) exportSeen = true
        else if (exportSeen) { exportSeen = false; exportSheet = false }
    }

    var savePath by rememberSaveable { mutableStateOf<String?>(null) }
    val saveLauncher = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("*/*")) { uri ->
        val path = savePath
        savePath = null
        val current = viewModel.uiState
        val file = path?.let { p -> current.files?.firstOrNull { it.path == p } ?: current.viewer?.file?.takeIf { it.path == p } }
        if (uri != null && file != null) viewModel.saveFile(file, uri.toString())
    }
    val save: (ProjectFile) -> Unit = { file ->
        savePath = file.path
        runCatching { saveLauncher.launch(file.name) }.onFailure { savePath = null }
    }

    var menuFor by remember { mutableStateOf<ProjectFile?>(null) }
    var deleteFor by remember { mutableStateOf<ProjectFile?>(null) }
    val listState = rememberLazyListState()
    val viewer = shown.viewer

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            if (viewer != null) {
                FileViewerTopBar(
                    file = viewer.file,
                    onBack = viewModel::closeFile,
                    onShare = { viewModel.shareFile(viewer.file) },
                    onSave = { save(viewer.file) },
                    onMore = { menuFor = viewer.file },
                )
            } else {
                TwoLineTopBar(title = projectName, subtitle = projectLine(project, gitState), onBack = onBack) {
                    IconButton(onClick = { projectMenu = true }) {
                        Icon(painterResource(R.drawable.ms_more_vert), contentDescription = "Project options")
                    }
                }
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            shown.transfer?.let { TransferCard(it, onCancel = viewModel::cancelTransfer) }
            if (projectJob != null && !(exportSheet && exportJob != null)) {
                TransferProgressCard(projectJob, onCancel = transfer::cancel, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
            } else if (projectResult != null && viewer == null) {
                TransferResultCard(projectResult, onDismiss = transfer::dismissResult, onOpen = null, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
            }
            if (viewer != null) {
                FileViewerBody(
                    viewer = viewer,
                    onShare = { viewModel.shareFile(viewer.file) },
                    onSave = { save(viewer.file) },
                    onMarkdownRendered = viewModel::setMarkdownRendered,
                )
            } else {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp),
                ) {
                    item(key = "tabs") {
                        PaButtonGroup(
                            options = listOf(
                                PaButtonGroupOption("files", "Files"),
                                PaButtonGroupOption("chats", "Chats"),
                                PaButtonGroupOption("branches", "Branches"),
                            ),
                            selectedId = shown.tab.name.lowercase(),
                            onSelect = { id -> viewModel.selectTab(ProjectTab.entries.firstOrNull { it.name.lowercase() == id } ?: ProjectTab.FILES) },
                        )
                    }
                    when (shown.tab) {
                        ProjectTab.FILES -> filesItems(
                            state = shown,
                            projectName = projectName,
                            projectType = projectType,
                            onAddFiles = addFiles.takeIf { holdsFiles },
                            onQuery = viewModel::setQuery,
                            onOpenDir = viewModel::openDir,
                            onOpenFile = viewModel::openFile,
                            onMore = { menuFor = it },
                            onRetry = viewModel::loadFiles,
                        )
                        ProjectTab.CHATS -> chatsItems(
                            state = shown,
                            projectName = projectName,
                            agents = agents,
                            branches = gitState?.sessions.orEmpty().associate { it.sessionId to it.branch },
                            onShowArchived = viewModel::setShowArchived,
                            onOlder = { viewModel.openOlderDelete() },
                            onOpen = onOpenChat,
                            onMore = { viewModel.openChatActions(projectId, it) },
                        )
                        ProjectTab.BRANCHES -> branchesItems(
                            projectName = projectName,
                            isGit = projectType == PROJECT_TYPE_GIT_REPO,
                            gitState = gitState,
                            connected = shown.connected,
                            chats = chatsById,
                            agents = agents,
                            finishing = projectsState.finishing,
                            now = System.currentTimeMillis(),
                            onClear = { projects.openClear(projectId) },
                            onDiscard = { discardFor = it },
                            onOpenChat = { work ->
                                onOpenChat(chatsById[work.sessionId] ?: ProjectChat(work.sessionId, work.agentId, "", null, work.lastUsedAt, false))
                            },
                            onChanges = onOpenChanges,
                            onMerge = { projects.finishSession(projectId, it.sessionId, "merge") },
                        )
                    }
                }
            }
        }
    }

    discardFor?.let { work ->
        DiscardBranchSheet(
            work = work,
            chatTitle = chatsById[work.sessionId]?.displayTitle(),
            onConfirm = { discardFor = null; projects.finishSession(projectId, work.sessionId, "discard") },
            onDismiss = { discardFor = null },
        )
    }
    projectsState.clear?.takeIf { it.projectId == projectId }?.let { plan ->
        ClearBranchesSheet(plan, onConfirm = projects::confirmClear, onDismiss = projects::closeClear)
    }
    menuFor?.let { file ->
        FileMenuSheet(
            file = file,
            inViewer = viewer != null,
            onDismiss = { menuFor = null },
            onOpen = { menuFor = null; viewModel.openFile(file) },
            onShare = { menuFor = null; viewModel.shareFile(file) },
            onSave = { menuFor = null; save(file) },
            onDelete = { menuFor = null; deleteFor = file },
        )
    }
    if (projectMenu) {
        val files = shown.files
        DetailSheet(onDismiss = { projectMenu = false }) {
            SheetTitle(projectName)
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                SheetAction(
                    R.drawable.ms_upload_file, "Add files", 0, 2,
                    onClick = { projectMenu = false; addFiles() },
                    supporting = when {
                        !holdsFiles -> "This project keeps memory notes only"
                        shown.tab == ProjectTab.FILES && shown.query.isBlank() && shown.dir.isNotEmpty() -> "Into ${shown.dir}/"
                        else -> "Into the project folder"
                    },
                    enabled = holdsFiles,
                )
                SheetAction(
                    R.drawable.ms_folder_zip, "Export as zip", 1, 2,
                    onClick = { projectMenu = false; exportSheet = true },
                    supporting = when {
                        files == null -> "Reading files…"
                        files.isEmpty() -> "No files yet"
                        else -> TransferFormat.files(files.size) + if (projectType == PROJECT_TYPE_GIT_REPO) ", without .git" else ""
                    },
                    enabled = !files.isNullOrEmpty(),
                )
            }
        }
    }
    if (exportSheet) {
        val files = shown.files.orEmpty()
        val zipName = ProjectTransferViewModel.zipName(projectName)
        DetailSheet(onDismiss = { exportSheet = false }) {
            SheetTitle("Export as zip")
            if (exportJob != null) {
                Column(Modifier.semantics { liveRegion = LiveRegionMode.Polite }, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    NoteText(
                        if (exportJob.phase == TransferPhase.COPYING) "Zipping ${exportJob.done} of ${TransferFormat.files(exportJob.total)}" else TransferText.progress(exportJob),
                    )
                    TransferMeter(exportJob)
                }
                Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.End) {
                    TextButton(onClick = transfer::cancel, enabled = exportJob.canCancel, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") }
                }
            } else {
                Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
                    Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        Icon(painterResource(R.drawable.ms_folder_zip), contentDescription = null, tint = MaterialTheme.colorScheme.primary)
                        Column(Modifier.weight(1f)) {
                            Text(zipName, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                "About ${TransferFormat.size(files.sumOf { it.size })} before compression · ${TransferFormat.files(files.size)}" +
                                    if (projectType == PROJECT_TYPE_GIT_REPO) " (.git not included)" else "",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
                Row(
                    Modifier.fillMaxWidth().padding(top = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    PaButton(
                        label = "Share", kind = PaButtonKind.TONAL, height = 48.dp,
                        onClick = { transfer.exportZip(projectId, projectName, null) },
                        leadingIcon = { Icon(painterResource(R.drawable.ms_share), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)) },
                    )
                    PaButton(
                        label = "Save to phone", kind = PaButtonKind.FILLED, height = 48.dp,
                        onClick = { exportSheet = false; runCatching { zipPicker.launch(zipName) } },
                        leadingIcon = { Icon(painterResource(R.drawable.ms_download), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)) },
                    )
                }
            }
        }
    }
    deleteFor?.let { file ->
        ConfirmSheet(
            title = "Delete ${file.path}?",
            body = "The file is removed from the project folder." +
                if (project?.type == PROJECT_TYPE_GIT_REPO) " In a git project it shows as a deleted file in Changes until a commit." else " This cannot be undone.",
            confirmLabel = "Delete",
            onConfirm = { deleteFor = null; viewModel.deleteFile(file) },
            onDismiss = { deleteFor = null },
        )
    }
    shown.olderDelete?.let { older ->
        OlderDeleteSheet(
            state = older,
            projectName = projectName,
            onPick = viewModel::openOlderDelete,
            onConfirm = viewModel::confirmOlderDelete,
            onDismiss = viewModel::closeOlderDelete,
        )
    }
}

private fun projectLine(project: ProjectItem?, git: ProjectGitState?): String {
    val type = when (project?.type) {
        null -> return ""
        PROJECT_TYPE_GIT_REPO -> "Git repository"
        PROJECT_TYPE_NOTES_ONLY -> "Notes only"
        else -> "Single file"
    }
    return if (project.type == PROJECT_TYPE_GIT_REPO && git != null) "$type · ${ProjectsFormat.summary(git)}" else type
}

@Composable
private fun TransferCard(transfer: FileTransferState, onCancel: () -> Unit) {
    val name = transfer.path.substringAfterLast('/')
    val verb = if (transfer.purpose == TransferPurpose.SHARE) "Preparing" else "Saving"
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainer,
        shape = RoundedCornerShape(16.dp),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Column(Modifier.padding(start = 16.dp, end = 4.dp, top = 8.dp, bottom = 12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("$verb $name", style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        "${ProjectDetailFormat.size(transfer.received)} of ${ProjectDetailFormat.size(transfer.size)}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                TextButton(onClick = onCancel, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") }
            }
            val fraction = if (transfer.size > 0) (transfer.received.toFloat() / transfer.size).coerceIn(0f, 1f) else 0f
            LinearProgressIndicator(
                progress = { fraction },
                modifier = Modifier.fillMaxWidth().padding(end = 12.dp).semantics { contentDescription = "$verb $name, ${(fraction * 100).toInt()} percent" },
            )
        }
    }
}

@Composable
internal fun DetailEmpty(title: String, body: String, icon: Int? = null, action: (@Composable () -> Unit)? = null) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 40.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        icon?.let {
            BigIcon(it)
            Spacer(Modifier.height(12.dp))
        }
        Text(title, style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.onSurface, textAlign = TextAlign.Center)
        Spacer(Modifier.height(8.dp))
        Text(body, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        action?.let {
            Spacer(Modifier.height(16.dp))
            it()
        }
    }
}

// ---- Files ----

@OptIn(ExperimentalLayoutApi::class)
private fun LazyListScope.filesItems(
    state: ProjectDetailUiState,
    projectName: String,
    projectType: String,
    onAddFiles: (() -> Unit)?,
    onQuery: (String) -> Unit,
    onOpenDir: (String) -> Unit,
    onOpenFile: (ProjectFile) -> Unit,
    onMore: (ProjectFile) -> Unit,
    onRetry: () -> Unit,
) {
    val files = state.files
    if (files == null) {
        item(key = "files-loading") {
            NoteText(
                if (state.connected || state.filesLoading) "Reading files…" else "Starting your agents to read this project's files…",
                modifier = Modifier.padding(top = 20.dp),
            )
        }
        return
    }
    if (state.filesError != null && files.isEmpty()) {
        item(key = "files-error") {
            if (projectType == PROJECT_TYPE_NOTES_ONLY) {
                DetailEmpty("No files in this project", "$projectName keeps memory notes only, so it has no folder for files.", R.drawable.ms_folder_open)
            } else {
                DetailEmpty("Files could not be read", state.filesError, R.drawable.ms_folder_open) {
                    PaButton(label = "Try again", onClick = onRetry, kind = PaButtonKind.TONAL, height = 48.dp)
                }
            }
        }
        return
    }
    if (files.isEmpty()) {
        item(key = "files-empty") {
            if (onAddFiles == null) {
                DetailEmpty("No files yet", "Ask an agent to create files in $projectName and they show up here.", R.drawable.ms_folder_open)
            } else {
                DetailEmpty("No files yet", "Add files from your phone, or ask an agent to create them.", R.drawable.ms_folder_open) {
                    PaButton(
                        label = "Add files", onClick = onAddFiles, kind = PaButtonKind.TONAL, height = 48.dp,
                        leadingIcon = { Icon(painterResource(R.drawable.ms_upload_file), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)) },
                    )
                }
            }
        }
        return
    }
    item(key = "files-search") {
        TextField(
            value = state.query,
            onValueChange = onQuery,
            singleLine = true,
            placeholder = { Text("Search files by name") },
            leadingIcon = { Icon(painterResource(R.drawable.ms_search), contentDescription = null) },
            trailingIcon = {
                if (state.query.isNotEmpty()) {
                    IconButton(onClick = { onQuery("") }) { Icon(painterResource(R.drawable.ms_close), contentDescription = "Clear search") }
                }
            },
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            shape = PaFull,
            colors = TextFieldDefaults.colors(
                focusedContainerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                unfocusedContainerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                focusedIndicatorColor = Color.Transparent,
                unfocusedIndicatorColor = Color.Transparent,
            ),
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp).semantics { contentDescription = "Search files by name" },
        )
    }
    val query = state.query.trim()
    if (query.isNotEmpty()) {
        val hits = ProjectFilesLogic.search(files, query)
        if (hits.isEmpty()) {
            item(key = "files-nomatch") {
                DetailEmpty("No files match", "No file in $projectName has “$query” in its name.") {
                    PaButton(label = "Clear search", onClick = { onQuery("") }, kind = PaButtonKind.TONAL, height = 48.dp)
                }
            }
            return
        }
        item(key = "files-matches") {
            NoteText(ProjectDetailFormat.plural(hits.size, "match", "matches"), modifier = Modifier.padding(top = 12.dp, bottom = 8.dp))
        }
        itemsIndexed(hits, key = { _, f -> "hit:${f.path}" }) { index, file ->
            FileRow(file, index, hits.size, withDir = true, onOpen = { onOpenFile(file) }, onMore = { onMore(file) })
        }
        return
    }
    val listing = ProjectFilesLogic.listFolder(files, state.dir)
    val crumbs = ProjectFilesLogic.crumbs(projectName, state.dir)
    item(key = "files-crumbs") {
        FlowRow(Modifier.fillMaxWidth().padding(top = 4.dp), verticalArrangement = Arrangement.Center) {
            crumbs.forEachIndexed { i, (label, path) ->
                if (i > 0) {
                    Icon(
                        painterResource(R.drawable.ms_chevron_right), contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(PaIconSize.Inline).align(Alignment.CenterVertically),
                    )
                }
                val last = i == crumbs.lastIndex
                TextButton(
                    onClick = { onOpenDir(path) },
                    enabled = !last,
                    modifier = Modifier.heightIn(min = 48.dp),
                    contentPadding = PaddingValues(horizontal = 8.dp),
                ) {
                    Text(
                        label,
                        style = MaterialTheme.typography.labelLarge,
                        color = if (last) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.primary,
                    )
                }
            }
        }
    }
    val count = listing.folders.size + listing.files.size
    if (count == 0) {
        item(key = "files-emptydir") { DetailEmpty("This folder is empty", "Files added here can be read by every agent in $projectName.") }
    }
    itemsIndexed(listing.folders, key = { _, d -> "dir:${d.path}" }) { index, folder ->
        Box(Modifier.padding(bottom = 2.dp)) {
            PaListItem(
                headline = folder.name,
                index = index,
                count = count,
                meta = ProjectDetailFormat.plural(folder.items, "item"),
                leading = { LeadIcon(R.drawable.ms_folder) },
                trailing = {
                    Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                },
                onClick = { onOpenDir(folder.path) },
            )
        }
    }
    itemsIndexed(listing.files, key = { _, f -> "file:${f.path}" }) { index, file ->
        FileRow(file, listing.folders.size + index, count, withDir = false, onOpen = { onOpenFile(file) }, onMore = { onMore(file) })
    }
    if (state.dir.isEmpty()) {
        item(key = "files-note") {
            val total = "${ProjectDetailFormat.plural(files.size, "file")} · ${ProjectDetailFormat.size(files.sumOf { it.size })}."
            val text = buildString {
                append(total)
                if (projectType == PROJECT_TYPE_GIT_REPO) append(" The .git folder is not shown.")
                if (state.filesTruncated) append(" Only the first ${files.size} files are listed.")
            }
            NoteText(text, small = true, modifier = Modifier.padding(top = 12.dp))
        }
    }
}

@Composable
private fun FileRow(file: ProjectFile, index: Int, count: Int, withDir: Boolean, onOpen: () -> Unit, onMore: () -> Unit) {
    Box(Modifier.padding(bottom = 2.dp)) {
        PaListItem(
            headline = file.name,
            index = index,
            count = count,
            meta = ProjectDetailFormat.fileMeta(file, withDir),
            leading = { LeadIcon(fileIcon(file.path)) },
            trailing = {
                IconButton(onClick = onMore) {
                    Icon(painterResource(R.drawable.ms_more_vert), contentDescription = "More for ${file.name}")
                }
            },
            onClick = onOpen,
        )
    }
}

@Composable
private fun FileMenuSheet(
    file: ProjectFile,
    inViewer: Boolean,
    onDismiss: () -> Unit,
    onOpen: () -> Unit,
    onShare: () -> Unit,
    onSave: () -> Unit,
    onDelete: () -> Unit,
) {
    DetailSheet(onDismiss) {
        SheetTitle(file.name)
        Text(
            "${file.path} · ${ProjectDetailFormat.size(file.size)}",
            style = MaterialTheme.typography.bodySmall,
            fontFamily = FontFamily.Monospace,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(6.dp))
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            if (inViewer) {
                SheetAction(R.drawable.ms_delete, "Delete", 0, 1, onDelete, danger = true)
            } else {
                SheetAction(R.drawable.ms_open_in_new, "Open", 0, 4, onOpen)
                SheetAction(R.drawable.ms_share, "Share", 1, 4, onShare, supporting = "Send it to another app")
                SheetAction(R.drawable.ms_download, "Save to phone", 2, 4, onSave, supporting = "Pick where to keep a copy")
                SheetAction(R.drawable.ms_delete, "Delete", 3, 4, onDelete, danger = true)
            }
        }
    }
}

// ---- Chats ----

private fun LazyListScope.chatsItems(
    state: ProjectDetailUiState,
    projectName: String,
    agents: List<AgentItem>,
    branches: Map<String, String>,
    onShowArchived: (Boolean) -> Unit,
    onOlder: () -> Unit,
    onOpen: (ProjectChat) -> Unit,
    onMore: (ProjectChat) -> Unit,
) {
    val chats = state.chats
    if (chats == null) {
        item(key = "chats-loading") {
            NoteText(
                if (state.connected) "Reading chats…" else "Starting your agents to read this project's chats…",
                modifier = Modifier.padding(top = 20.dp),
            )
        }
        return
    }
    val archived = state.archivedChats.orEmpty()
    item(key = "chats-head") {
        Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            PaFilterChip(
                label = "Show archived" + if (archived.isNotEmpty()) " (${archived.size})" else "",
                selected = state.showArchived,
                onClick = { onShowArchived(!state.showArchived) },
            )
            Spacer(Modifier.weight(1f))
            TextButton(onClick = onOlder, modifier = Modifier.heightIn(min = 48.dp)) { Text("Delete chats older than…") }
        }
    }
    val list = (if (state.showArchived) chats + archived else chats).distinctBy { it.id }.sortedByDescending { it.lastMessageAt }
    if (list.isEmpty()) {
        item(key = "chats-empty") {
            DetailEmpty(
                "No chats here",
                if (archived.isNotEmpty()) "Every chat in $projectName is archived. Turn on Show archived to see them."
                else "Chats started while $projectName is the active project show up here.",
            )
        }
        return
    }
    itemsIndexed(list, key = { _, c -> "chat:${c.id}" }) { index, chat ->
        ChatRow(
            chat = chat,
            agent = agents.firstOrNull { it.id == chat.agentId },
            branch = branches[chat.id],
            index = index,
            count = list.size,
            onOpen = { onOpen(chat) },
            onMore = { onMore(chat) },
        )
    }
    item(key = "chats-note") {
        NoteText("Press and hold a chat, or use its menu, to rename, archive or delete it.", small = true, modifier = Modifier.padding(top = 12.dp))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatRow(
    chat: ProjectChat,
    agent: AgentItem?,
    branch: String?,
    index: Int,
    count: Int,
    onOpen: () -> Unit,
    onMore: () -> Unit,
) {
    val shape = groupItemShape(index, count)
    Surface(
        shape = shape,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth().padding(bottom = 2.dp).clip(shape)
            .combinedClickable(onClick = onOpen, onLongClick = onMore, onLongClickLabel = "Rename, archive or delete"),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(start = 16.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            AgentAvatarBadge(agent?.let { avatarFor(it) } ?: avatarFor(chat.agentId), size = 40.dp)
            Column(Modifier.weight(1f)) {
                Text(chat.displayTitle(), style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    listOfNotNull(agent?.name, ProjectDetailFormat.chatMeta(chat).takeIf { it.isNotBlank() }).joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!branch.isNullOrBlank()) BranchChip(branch)
            }
            IconButton(onClick = onMore) {
                Icon(painterResource(R.drawable.ms_more_vert), contentDescription = "More for ${chat.displayTitle()}")
            }
        }
    }
}

@Composable
internal fun BranchChip(branch: String) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = MaterialTheme.colorScheme.surfaceContainerHighest,
        modifier = Modifier.padding(top = 4.dp).semantics(mergeDescendants = true) { contentDescription = "Branch $branch" },
    ) {
        Row(Modifier.padding(horizontal = 8.dp, vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(painterResource(R.drawable.ms_account_tree), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(PaIconSize.Meta))
            Spacer(Modifier.width(4.dp))
            Text(
                branch,
                style = MaterialTheme.typography.labelMedium,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun OlderDeleteSheet(
    state: OlderDeleteState,
    projectName: String,
    onPick: (Int) -> Unit,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    DetailSheet(onDismiss) {
        SheetTitle("Delete chats older than…")
        NoteText("In $projectName, archived chats included. Their branches are deleted too.")
        Spacer(Modifier.height(8.dp))
        PaButtonGroup(
            options = listOf(PaButtonGroupOption("7", "7 days"), PaButtonGroupOption("30", "30 days"), PaButtonGroupOption("90", "90 days")),
            selectedId = state.days.toString(),
            onSelect = { if (!state.working) onPick(it.toInt()) },
        )
        Spacer(Modifier.height(8.dp))
        val preview = state.preview
        val count = preview?.deletable?.size ?: 0
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = Color.Transparent,
            border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
        ) {
            Text(
                when {
                    state.error != null -> state.error
                    state.loading || preview == null -> "Checking what this would delete…"
                    preview.chats.isEmpty() -> "No chats older than ${state.days} days."
                    else -> ProjectDetailFormat.bulkLoss(preview)
                },
                style = MaterialTheme.typography.bodyMedium,
                color = if (state.error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.padding(16.dp),
            )
        }
        if (count > 0) NoteText("This cannot be undone.", small = true)
        SheetButtons(
            confirmLabel = when {
                state.working -> "Deleting…"
                count > 0 -> "Delete ${ProjectDetailFormat.plural(count, "chat")}"
                else -> "Nothing to delete"
            },
            confirmEnabled = count > 0 && !state.working && !state.loading,
            onConfirm = onConfirm,
            onDismiss = onDismiss,
        )
    }
}

// ---- Sheets ----

@Composable
internal fun DetailSheet(onDismiss: () -> Unit, content: @Composable () -> Unit) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLowest,
        contentColor = MaterialTheme.colorScheme.onSurface,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
        Column(
            Modifier.fillMaxWidth().navigationBarsPadding().padding(start = 20.dp, end = 20.dp, bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) { content() }
    }
}

@Composable
internal fun SheetButtons(
    confirmLabel: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    confirmEnabled: Boolean = true,
    kind: PaButtonKind = PaButtonKind.DANGER,
    cancelLabel: String = "Cancel",
) {
    Row(
        Modifier.fillMaxWidth().padding(top = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        PaButton(label = cancelLabel, onClick = onDismiss, kind = PaButtonKind.TEXT, height = 48.dp)
        PaButton(label = confirmLabel, onClick = onConfirm, kind = kind, enabled = confirmEnabled, height = 48.dp)
    }
}

/** A destructive confirmation: says what is lost, then Cancel / confirm. */
@Composable
internal fun ConfirmSheet(title: String, body: String, confirmLabel: String, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    DetailSheet(onDismiss) {
        SheetTitle(title)
        NoteText(body)
        SheetButtons(confirmLabel = confirmLabel, onConfirm = onConfirm, onDismiss = onDismiss)
    }
}
