package com.pocketagents.ui.blocks

import androidx.compose.material3.MaterialTheme
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.ui.theme.*

/**
 * Table block. Renders a header row plus data rows with alternating background.
 */
@Composable
fun TableBlock(block: Block.Table) {
    val colCount = block.headers.size
    val colWeight = 1f / colCount

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        color = MaterialTheme.colorScheme.surfaceContainer,
        shape = RoundedCornerShape(4.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(modifier = Modifier.padding(10.dp)) {
            // Header
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = androidx.compose.ui.Alignment.CenterVertically,
            ) {
                block.headers.forEach { header ->
                    Text(
                        text = header,
                        modifier = Modifier.weight(colWeight),
                        style = TextStyle(
                            fontFamily = RobotoMonoFamily,
                            fontWeight = FontWeight.Bold,
                            fontSize = PaType.labelSmall.fontSize,
                            color = MaterialTheme.colorScheme.onSurface,
                        ),
                    )
                }
            }
            Spacer(modifier = Modifier.height(2.dp))

            // Separator
            Row(modifier = Modifier.fillMaxWidth()) {
                Surface(
                    modifier = Modifier.fillMaxWidth().height(1.dp),
                    color = MaterialTheme.colorScheme.outlineVariant,
                    shape = RoundedCornerShape(0.dp),
                ) {}
            }
            Spacer(modifier = Modifier.height(4.dp))

            // Rows
            block.rows.forEachIndexed { rowIndex, row ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(if (rowIndex % 2 == 1) MaterialTheme.colorScheme.surfaceContainer else Color.Transparent),
                    verticalAlignment = androidx.compose.ui.Alignment.CenterVertically,
                ) {
                    row.forEachIndexed { cellIndex, cell ->
                        Text(
                            text = cell,
                            modifier = Modifier.weight(colWeight),
                            style = TextStyle(
                                fontFamily = RobotoMonoFamily,
                                fontSize = PaType.labelSmall.fontSize,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            ),
                        )
                    }
                }
                if (rowIndex < block.rows.size - 1) {
                    Spacer(modifier = Modifier.height(2.dp))
                }
            }
        }
    }
}
