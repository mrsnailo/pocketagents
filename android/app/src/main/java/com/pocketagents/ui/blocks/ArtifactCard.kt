package com.pocketagents.ui.blocks

import androidx.compose.material3.MaterialTheme
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.ui.theme.*

/**
 * Artifact card. Renders a rendered artifact (generated file, chart, doc) with
 * title, description, type badge, and an action to open it.
 */
@Composable
fun ArtifactCard(block: Block.ArtifactCard, onOpen: () -> Unit = {}) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp)
            .clickable(onClick = onOpen),
        color = MaterialTheme.colorScheme.surfaceContainer,
        shape = RoundedCornerShape(4.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = androidx.compose.foundation.layout.Arrangement.SpaceBetween,
            ) {
                Text(
                    text = block.title,
                    style = TextStyle(
                        fontFamily = RobotoMonoFamily,
                        fontWeight = FontWeight.Bold,
                        fontSize = PaType.bodySmall.fontSize,
                        color = MaterialTheme.colorScheme.onSurface,
                    ),
                    maxLines = 1,
                )
                block.artifactType?.let { type ->
                    Surface(
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                        color = MaterialTheme.colorScheme.surfaceContainer,
                        shape = RoundedCornerShape(3.dp),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    ) {
                        Text(
                            text = type.uppercase(),
                            style = TextStyle(
                                fontFamily = RobotoMonoFamily,
                                fontSize = PaType.labelSmall.fontSize,
                                color = MaterialTheme.colorScheme.tertiary,
                            ),
                        )
                    }
                }
            }
            Spacer(modifier = Modifier.height(8.dp))

            block.description?.let { desc ->
                Text(
                    text = desc,
                    style = TextStyle(
                        fontFamily = MaterialTheme.typography.bodyLarge.fontFamily,
                        fontSize = PaType.labelSmall.fontSize,
                        lineHeight = 16.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    ),
                    maxLines = 2,
                )
                Spacer(modifier = Modifier.height(10.dp))
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = androidx.compose.foundation.layout.Arrangement.SpaceBetween,
            ) {
                Text(
                    text = block.createdAt?.let { formatTime(it) } ?: "",
                    style = TextStyle(
                        fontFamily = RobotoMonoFamily,
                        fontSize = PaType.labelSmall.fontSize,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    ),
                )
                Text(
                    text = "OPEN →",
                    style = TextStyle(
                        fontFamily = RobotoMonoFamily,
                        fontSize = PaType.labelSmall.fontSize,
                        color = MaterialTheme.colorScheme.primary,
                    ),
                )
            }
        }
    }
}

private fun formatTime(millis: Long): String {
    val h = millis / 3_600_000
    val m = (millis % 3_600_000) / 60_000
    val s = (millis % 60_000) / 1000
    return "%02d:%02d:%02d".format(h, m, s)
}
