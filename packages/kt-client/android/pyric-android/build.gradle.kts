import java.net.URI
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion
import org.jetbrains.kotlin.gradle.tasks.KotlinCompile

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
    `maven-publish`
}

val syncSharedKtClientSources by tasks.registering(Sync::class) {
    from(layout.projectDirectory.dir("../../src/main/kotlin"))
    exclude("com/google/firebase/storage/CancellableTask.kt")
    // Supplied by com.google.android.gms:play-services-basement on Android to avoid duplicate-class conflicts.
    exclude("com/google/firebase/FirebaseException.kt")
    into(layout.buildDirectory.dir("generated/pyricSharedSources"))
}

android {
    namespace = "dev.pyric.android"
    compileSdk = 35

    defaultConfig {
        minSdk = 30
    }

    sourceSets {
        named("main") {
            kotlin.srcDir(syncSharedKtClientSources.map { it.destinationDir })
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    publishing {
        singleVariant("release") {}
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
        languageVersion.set(KotlinVersion.KOTLIN_2_0)
        apiVersion.set(KotlinVersion.KOTLIN_2_0)
    }
}

tasks.named("preBuild") {
    dependsOn(syncSharedKtClientSources)
}

tasks.withType<KotlinCompile>().configureEach {
    dependsOn(syncSharedKtClientSources)
}

dependencies {
    api("com.google.android.gms:play-services-basement:18.4.0")
    api("com.google.android.gms:play-services-tasks:18.2.0")
    api("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.9.0")
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}

afterEvaluate {
    publishing {
        publications {
            create<MavenPublication>("release") {
                from(components["release"])
                groupId = "dev.pyric"
                artifactId = "pyric-android"
                version = project.version.toString()
                pom {
                    name.set("Pyric Android SDK")
                    description.set("Drop-in Firebase Android SDK client backed by the Pyric local sandbox.")
                    url.set("https://github.com/davideast/pyric")
                    licenses {
                        license {
                            name.set("Apache-2.0")
                            url.set("https://www.apache.org/licenses/LICENSE-2.0.txt")
                        }
                    }
                }
            }
        }
        repositories {
            maven {
                name = "pyricMaven"
                url = rootProject.extra["pyricMavenRepoUri"] as URI
            }
        }
    }
}
