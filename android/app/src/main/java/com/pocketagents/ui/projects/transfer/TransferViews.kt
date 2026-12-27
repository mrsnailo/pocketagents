package com.pocketagents.ui.projects.transfer

import androidx.compose.foundation.layout.Arrangement
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind

object TransferText {
    /** The line under a running copy's title. */
    fun progress(job: TransferJob): String = when (job.phase) {
        TransferPhase.PREPARING -> if (job.kind == TransferKind.EXPORT_ZIP) "Listing files…" else "Checking what to copy…"
        TransferPhase.FINISHING -> if (job.kind == TransferKind.IMPORT_FOLDER) "Saving a first commit…" else "Finishing…"
        TransferPhase.COPYING -> "${"%,d".format(job.done)} of ${TransferFormat.files(job.total)} · ${TransferFormat.size(job.bytesDone)}"
    }

    fun fraction(job: TransferJob): Float = when {
        job.phase == TransferPhase.FINISHING -> 1f
        job.bytesTotal > 0 -> (job.bytesDone.toFloat() / job.bytesTotal).coerceIn(0f, 1f)
        job.total > 0 -> (job.done.toFloat() / job.total).coerceIn(0f, 1f)
        else -> 0f
    }
}

/** A running import or export: title, counts, a meter and Cancel. */
@Composable
fun TransferProgressCard(job: TransferJob, onCancel: () -> Unit, modifier: Modifier = Modifier) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainer,
        shape = RoundedCornerShape(16.dp),
        modifier = modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Column(Modifier.padding(start = 16.dp, end = 4.dp, top = 8.dp, bottom = 12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).padding(vertical = 6.dp)) {
                    Text(job.title, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(TransferText.progress(job), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (job.canCancel) {
                    TextButton(onClick = onCancel, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") }
                }
            }
            TransferMeter(job, Modifier.padding(end = 12.dp))
        }
    }
}

@Composable
fun TransferMeter(job: TransferJob, modifier: Modifier = Modifier) {
    val label = "${job.title}, ${(TransferText.fraction(job) * 100).toInt()} percent"
    if (job.phase == TransferPhase.COPYING) {
        LinearProgressIndicator(
            progress = { TransferText.fraction(job) },
            modifier = modifier.fillMaxWidth().semantics { contentDescription = label },
        )
    } else {
        LinearProgressIndicator(modifier = modifier.fillMaxWidth().semantics { contentDescription = job.title })
    }
}

/** What a finished import did, until dismissed. [onOpen] is offered for a new project. */
@Composable
fun TransferResultCard(result: TransferResult, onDismiss: () -> Unit, onOpen: (() -> Unit)?, modifier: Modifier = Modifier) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainer,
        shape = RoundedCornerShape(16.dp),
        modifier = modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Column(Modifier.padding(start = 16.dp, end = 12.dp, top = 14.dp, bottom = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(painterResource(R.drawable.ms_check_circle), contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(PaIconSize.Button))
                Text(result.head, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            }
            Spacer(Modifier.height(6.dp))
            Text(result.text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = onDismiss, modifier = Modifier.heightIn(min = 48.dp)) { Text("Done") }
                if (onOpen != null) {
                    Spacer(Modifier.size(8.dp))
                    PaButton(label = "Open", onClick = onOpen, kind = PaButtonKind.TONAL, height = 48.dp)
                }
            }
        }
    }
}
