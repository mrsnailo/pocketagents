package com.pocketagents.ui.components

import androidx.compose.foundation.background
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsPropertyReceiver
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.unit.dp
import com.pocketagents.ui.theme.PaFull

data class PaButtonGroupOption(
    val id: String,
    val label: String,
    val icon: ImageVector? = null,
    val iconRes: Int? = null,
)

@Composable
fun PaButtonGroup(
    options: List<PaButtonGroupOption>,
    selectedId: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        options.forEachIndexed { index, option ->
            val selected = option.id == selectedId
            PaButtonGroupSegment(
                option = option,
                selected = selected,
                index = index,
                count = options.size,
                modifier = Modifier.weight(1f),
                onClick = { onSelect(option.id) },
            )
        }
    }
}

@Composable
private fun PaButtonGroupSegment(
    option: PaButtonGroupOption,
    selected: Boolean,
    index: Int,
    count: Int,
    modifier: Modifier,
    onClick: () -> Unit,
) {
    val shape = if (selected) {
        PaFull
    } else when {
        count == 1 -> PaFull
        index == 0 -> RoundedCornerShape(topStart = 9999.dp, bottomStart = 9999.dp, topEnd = 4.dp, bottomEnd = 4.dp)
        index == count - 1 -> RoundedCornerShape(topStart = 4.dp, bottomStart = 4.dp, topEnd = 9999.dp, bottomEnd = 9999.dp)
        else -> RoundedCornerShape(4.dp)
    }
    Row(
        modifier = modifier
            .heightIn(min = 40.dp)
            .defaultMinSize(minHeight = 48.dp)
            .clip(shape)
            .background(
                if (selected) MaterialTheme.colorScheme.secondary else MaterialTheme.colorScheme.surfaceContainerHighest,
            )
            .clickable(onClick = onClick)
            .semantics {
                role = Role.RadioButton
                this.selected = selected
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        if (option.icon != null) {
            Icon(
                imageVector = option.icon,
                contentDescription = null,
                tint = if (selected) MaterialTheme.colorScheme.onSecondary else MaterialTheme.colorScheme.onSurfaceVariant,
            )
            androidx.compose.foundation.layout.Spacer(Modifier.width(6.dp))
        } else if (option.iconRes != null) {
            Icon(
                painter = androidx.compose.ui.res.painterResource(option.iconRes),
                contentDescription = null,
                modifier = Modifier.size(PaIconSize.Inline),
                tint = if (selected) MaterialTheme.colorScheme.onSecondary else MaterialTheme.colorScheme.onSurfaceVariant,
            )
            androidx.compose.foundation.layout.Spacer(Modifier.width(6.dp))
        } else if (selected) {
            Icon(
                painter = androidx.compose.ui.res.painterResource(com.pocketagents.R.drawable.ms_check),
                contentDescription = null,
                modifier = Modifier.size(PaIconSize.Inline),
                tint = MaterialTheme.colorScheme.onSecondary,
            )
            androidx.compose.foundation.layout.Spacer(Modifier.width(6.dp))
        }
        Text(
            text = option.label,
            style = MaterialTheme.typography.labelLarge,
            color = if (selected) MaterialTheme.colorScheme.onSecondary else MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
        )
    }
}

@Composable
fun PaFilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val shape = RoundedCornerShape(8.dp)
    Row(
        modifier = modifier
            .heightIn(min = 32.dp)
            .defaultMinSize(minHeight = 48.dp)
            .clip(shape)
            .background(
                if (selected) MaterialTheme.colorScheme.secondaryContainer else MaterialTheme.colorScheme.surface,
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp)
            .semantics {
                role = Role.RadioButton
                this.selected = selected
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge,
            color = if (selected) MaterialTheme.colorScheme.onSecondaryContainer else MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}
