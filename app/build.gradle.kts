plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Build number from GitHub Actions, so every new APK installs over the old one.
val build = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()

android {
    namespace = "com.nickar.myanalytics"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.nickar.myanalytics"
        minSdk = 26
        targetSdk = 35
        versionCode = build
        versionName = "1.0.$build"
    }
    signingConfigs {
        // Personal sideload key, kept in the repo so every build can update the installed app.
        create("release") {
            storeFile = file("myanalytics.keystore")
            storePassword = "myanalytics"
            keyAlias = "myanalytics"
            keyPassword = "myanalytics"
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.core:core-ktx:1.13.1")
}
