# Run on your phone

For programs that use Canvas, Ui, App or OpenGL, a **Run on Android** action appears above `main`.

It builds a debug-signed APK with `--target android`, installs it on a connected phone over `adb` and starts it. Turn on **USB debugging** on the phone first.

If the Android tools are missing, run *OmniScript: Set up target tools* once.

`omniscript.androidPackage` and `omniscript.androidAppName` set the application id and the name under the icon.
