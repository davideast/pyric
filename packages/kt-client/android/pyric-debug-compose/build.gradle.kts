import java.net.URI
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion
import org.jetbrains.kotlin.gradle.tasks.KotlinCompile

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    `maven-publish`
}

val syncDebugComposeSources by tasks.registering(Sync::class) {
    from(layout.projectDirectory.dir("../../debug-compose/src/main/kotlin"))
    into(layout.buildDirectory.dir("generated/debugComposeSources"))
}

android {
    namespace = "dev.pyric.debug.compose"
    compileSdk = 35

    defaultConfig {
        minSdk = 30
    }

    buildFeatures {
        compose = true
    }

    sourceSets {
        named("main") {
            kotlin.srcDir(syncDebugComposeSources.map { it.destinationDir })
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
    dependsOn(syncDebugComposeSources)
}

tasks.withType<KotlinCompile>().configureEach {
    dependsOn(syncDebugComposeSources)
}

dependencies {
    api(project(":pyric-android"))
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.9.0")
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.compose.runtime:runtime")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui")
}

afterEvaluate {
    publishing {
        publications {
            create<MavenPublication>("release") {
                from(components["release"])
                groupId = "dev.pyric"
                artifactId = "pyric-debug-compose"
                version = project.version.toString()
                pom {
                    name.set("Pyric Debug Compose UI")
                    description.set("Jetpack Compose debug overlay and local Auth session tools for Pyric Android apps.")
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
