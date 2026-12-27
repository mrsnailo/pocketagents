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
 * Link preview card. Renders a URL with optional title/description/image.
 * Never leaks secret values (per F18 write-only secrets).
 */
@Composable
fun LinkPreview(block: Block.LinkPreview, onOpen: () -> Unit = {}) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp)
            .clickable(onClick = onOpen),
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        shape = RoundedCornerShape(4.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            // URL chip
            Text(
                text = block.url,
                style = TextStyle(
                    fontFamily = RobotoMonoFamily,
                    fontSize = PaType.labelSmall.fontSize,
                    color = MaterialTheme.colorScheme.primary,
                ),
                maxLines = 1,
            )
            Spacer(modifier = Modifier.height(6.dp))

            // Title
            block.title?.let { title ->
                Text(
                    text = title,
                    style = TextStyle(
                        fontFamily = RobotoMonoFamily,
                        fontWeight = FontWeight.Bold,
                        fontSize = PaType.bodySmall.fontSize,
                        color = MaterialTheme.colorScheme.onSurface,
                    ),
                )
                Spacer(modifier = Modifier.height(4.dp))
            }

            // Description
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
                Spacer(modifier = Modifier.height(8.dp))
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = androidx.compose.foundation.layout.Arrangement.End,
            ) {
                Text(
                    text = "VISIT →",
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
