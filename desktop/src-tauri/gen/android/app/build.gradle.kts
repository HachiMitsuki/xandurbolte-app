import groovy.json.JsonSlurper
import groovy.json.JsonOutput
import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// 鍵と合言葉をリポジトリに入れないため、署名の設定は外のファイルから読む。
val signingPropertiesFile = file(
    System.getenv("XANDURBOLTE_SIGNING_PROPERTIES")
        ?: "${System.getProperty("user.home")}/.xandurbolte-signing/keystore.properties"
)
val signingProperties = Properties()
val signingProblem = if (!signingPropertiesFile.isFile) {
    "署名の設定ファイルが見つかりません。"
} else {
    try {
        signingPropertiesFile.reader(Charsets.UTF_8).use { signingProperties.load(it) }
        val missingKeys = listOf("storeFile", "password", "keyAlias").filter {
            signingProperties.getProperty(it).isNullOrBlank()
        }
        if (missingKeys.isEmpty()) null else
            "署名の設定に必要な項目がありません: ${missingKeys.joinToString("、")}。"
    } catch (_: Exception) {
        // 読み込みの失敗でも合言葉を例外やログに出さない。
        "署名の設定ファイルを読み込めません。"
    }
}

// 設定の読み込みと debug は鍵なしで使えるよう、release の実行直前に確かめる。
gradle.taskGraph.whenReady {
    if (allTasks.any { it.name.contains("Release", ignoreCase = true) } && signingProblem != null) {
        throw GradleException(
            "$signingProblem 探した場所: ${signingPropertiesFile.absolutePath}。" +
                "README.md の「署名（入れるための印）」を見て設定してください。"
        )
    }
}

val androidPackage = "com.hachimitsuki.xandurbolte"

// 一部だけ読めた場合も通知を無効にする。例外には設定の値が含まれ得るので表示しない。
fun readFirebaseConfig(packageName: String): Map<String, String> {
    val path = System.getenv("XANDURBOLTE_GOOGLE_SERVICES_JSON")?.takeIf { it.isNotBlank() }
        ?: "${System.getProperty("user.home")}/.xandurbolte-signing/google-services.json"
    val root = File(path).reader(Charsets.UTF_8).use { JsonSlurper().parse(it) } as Map<*, *>
    val project = root["project_info"] as Map<*, *>
    val client = (root["client"] as List<*>).filterIsInstance<Map<*, *>>().first {
        val info = it["client_info"] as? Map<*, *>
        (info?.get("android_client_info") as? Map<*, *>)?.get("package_name") == packageName
    }
    val info = client["client_info"] as Map<*, *>
    val key = (client["api_key"] as List<*>).first() as Map<*, *>
    return mapOf(
        "FIREBASE_PROJECT_ID" to project["project_id"] as String,
        "FIREBASE_SENDER_ID" to project["project_number"] as String,
        "FIREBASE_APP_ID" to info["mobilesdk_app_id"] as String,
        "FIREBASE_API_KEY" to key["current_key"] as String,
    ).also { fields ->
        require(fields.values.all { it.isNotBlank() })
    }
}

val firebaseFields = try {
    readFirebaseConfig(androidPackage)
} catch (_: Exception) {
    emptyMap()
}
gradle.taskGraph.whenReady {
    if (firebaseFields.isEmpty() && allTasks.any { it.name.contains("Release", ignoreCase = true) }) {
        logger.lifecycle("通知の設定が無いので通知なしで組み立てる")
    }
}

android {
    compileSdk = 37
    namespace = "com.hachimitsuki.xandurbolte"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = androidPackage
        for (field in listOf("FIREBASE_PROJECT_ID", "FIREBASE_SENDER_ID", "FIREBASE_APP_ID", "FIREBASE_API_KEY")) {
            buildConfigField("String", field, JsonOutput.toJson(firebaseFields[field].orEmpty()))
        }
        minSdk = 24
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        create("release") {
            if (signingProblem == null) {
                storeFile = file(signingProperties.getProperty("storeFile"))
                storePassword = signingProperties.getProperty("password")
                keyAlias = signingProperties.getProperty("keyAlias")
                keyPassword = signingProperties.getProperty("password")
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            // Play に提出する人を確かめてもらうため、外に保管した upload key（提出用の鍵）で署名する。
            // スマホに配るときの最終の署名は Play が付け直す。
            signingConfig = signingConfigs.getByName("release")
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation(platform("com.google.firebase:firebase-bom:35.3.0"))
    implementation("com.google.firebase:firebase-messaging")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
