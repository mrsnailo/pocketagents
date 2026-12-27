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

/** The Git built-in tool icon must read as `< >`, not as two chevrons crossing into an ×. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class CodeSymbolShapeTest {
    @Test fun codeSymbolHasAnEmptyCentreAndInkOnBothSides() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val size = 48
        val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val drawable = context.getDrawable(R.drawable.ms_code)!!.mutate()
        drawable.setBounds(0, 0, size, size)
        drawable.setTint(Color.BLACK)
        drawable.draw(Canvas(bitmap))
        fun inked(x: Int, y: Int) = Color.alpha(bitmap.getPixel(x, y)) > 0
        // Centre band between the brackets stays empty (an × would fill it).
        for (x in 21..26) for (y in 20..27) assertTrue("centre pixel ($x,$y) is inked", !inked(x, y))
        // Each bracket's apex sits at mid-height near the outer edges.
        assertTrue("left bracket missing", (4..8).any { inked(it, 24) })
        assertTrue("right bracket missing", (39..43).any { inked(it, 24) })
        bitmap.recycle()
    }
}
