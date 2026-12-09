import java.net.URI
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion
import org.jetbrains.kotlin.gradle.tasks.KotlinCompile

plugins {
    `java-library`
    id("org.jetbrains.kotlin.jvm")
    `maven-publish`
}

val syncPyricKtSources by tasks.registering(Sync::class) {
    from(layout.projectDirectory.dir("../../src/main/kotlin"))
    into(layout.buildDirectory.dir("generated/pyricKtSources"))
}

java {
    sourceCompatibility = JavaVersion.VERSION_11
    targetCompatibility = JavaVersion.VERSION_11
}

kotlin {
    sourceSets {
        named("main") {
            kotlin.srcDir(syncPyricKtSources.map { it.destinationDir })
        }
    }
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_11)
        languageVersion.set(KotlinVersion.KOTLIN_2_0)
        apiVersion.set(KotlinVersion.KOTLIN_2_0)
    }
}

tasks.withType<KotlinCompile>().configureEach {
    dependsOn(syncPyricKtSources)
}

dependencies {
    api(project(":pyric-gms-tasks-stub"))
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}

publishing {
    publications {
        create<MavenPublication>("mavenJava") {
            from(components["java"])
            groupId = "dev.pyric"
            artifactId = "pyric-kt"
            version = project.version.toString()
            pom {
                name.set("Pyric Kotlin JVM SDK")
                description.set("Pure-JVM Kotlin Firebase SDK client backed by the Pyric local sandbox.")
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
