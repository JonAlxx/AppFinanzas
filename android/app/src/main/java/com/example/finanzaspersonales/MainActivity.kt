package com.example.finanzaspersonales
import expo.modules.splashscreen.SplashScreenManager

import android.content.Intent
import android.os.Build
import android.os.Bundle

import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

import expo.modules.ReactActivityDelegateWrapper

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Set the theme to AppTheme BEFORE onCreate to support
    // coloring the background, status bar, and navigation bar.
    // This is required for expo-splash-screen.
    // setTheme(R.style.AppTheme);
    // @generated begin expo-splashscreen - expo prebuild (DO NOT MODIFY) sync-f3ff59a738c56c9a6119210cb55f0b613eb8b6af
    SplashScreenManager.registerOnActivity(this)
    // @generated end expo-splashscreen
    // Antes de que React Native lea el Intent (Linking.getInitialURL).
    stripStaleDeepLink(intent)
    super.onCreate(null)
  }

  /**
   * singleTask: cada nuevo Intent (launcher, widget sin URI, widget "+ Registrar") reemplaza al
   * anterior. Sin setIntent(), getIntent() conservaría el deep link viejo y
   * Linking.getInitialURL() lo devolvería otra vez al remontar la UI.
   */
  override fun onNewIntent(intent: Intent) {
    stripStaleDeepLink(intent)
    super.onNewIntent(intent)
    setIntent(intent)
  }

  /**
   * Al relanzar desde Recientes, Android reentrega el Intent original de la tarea (que puede ser
   * finanzasapp://add-transaction). Ese relanzamiento no es un toque nuevo: se limpia la URI.
   */
  private fun stripStaleDeepLink(intent: Intent?) {
    if (intent == null) return
    if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
      intent.data = null
      intent.removeExtra(EXTRA_WIDGET_ACTION)
    }
  }

  companion object {
    /** Extra que agrega WidgetExpensesProvider al botón "+ Registrar". */
    const val EXTRA_WIDGET_ACTION = "action"
  }

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "main"

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate {
    return ReactActivityDelegateWrapper(
          this,
          BuildConfig.IS_NEW_ARCHITECTURE_ENABLED,
          object : DefaultReactActivityDelegate(
              this,
              mainComponentName,
              fabricEnabled
          ){})
  }

  /**
    * Align the back button behavior with Android S
    * where moving root activities to background instead of finishing activities.
    * @see <a href="https://developer.android.com/reference/android/app/Activity#onBackPressed()">onBackPressed</a>
    */
  override fun invokeDefaultOnBackPressed() {
      if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
          if (!moveTaskToBack(false)) {
              // For non-root activities, use the default implementation to finish them.
              super.invokeDefaultOnBackPressed()
          }
          return
      }

      // Use the default back button implementation on Android S
      // because it's doing more than [Activity.moveTaskToBack] in fact.
      super.invokeDefaultOnBackPressed()
  }
}
