package com.pocketagents.unit

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.pocketagents.R
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class MaterialSymbolsVisibilityTest {
    @Test fun everyImportedSymbolRendersInsideItsViewport() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val symbols = R.drawable::class.java.declaredFields.filter { it.name.startsWith("ms_") }
        assertTrue("Expected the bundled Material Symbols catalog", symbols.size >= 51)
        symbols.forEach { field ->
            val drawable = context.getDrawable(field.getInt(null))!!.mutate()
            val bitmap = Bitmap.createBitmap(48, 48, Bitmap.Config.ARGB_8888)
            drawable.setBounds(0, 0, 48, 48)
            drawable.setTint(Color.BLACK)
            drawable.draw(Canvas(bitmap))
            val pixels = IntArray(48 * 48)
            bitmap.getPixels(pixels, 0, 48, 0, 0, 48, 48)
            assertTrue("${field.name} is blank or outside its viewport", pixels.count { Color.alpha(it) > 0 } >= 24)
            bitmap.recycle()
        }
    }
}
