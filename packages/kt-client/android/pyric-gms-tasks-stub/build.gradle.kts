import java.net.URI
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion
import org.jetbrains.kotlin.gradle.tasks.KotlinCompile

plugins {
    `java-library`
    id("org.jetbrains.kotlin.jvm")
    `maven-publish`
}

val syncGmsTasksStubSources by tasks.registering(Sync::class) {
    from(layout.projectDirectory.dir("../../gms-tasks-stub/src/main/kotlin"))
    into(layout.buildDirectory.dir("generated/gmsTasksStubSources"))
}

java {
    sourceCompatibility = JavaVersion.VERSION_11
    targetCompatibility = JavaVersion.VERSION_11
}

kotlin {
    sourceSets {
        named("main") {
            kotlin.srcDir(syncGmsTasksStubSources.map { it.destinationDir })
        }
    }
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_11)
        languageVersion.set(KotlinVersion.KOTLIN_2_0)
        apiVersion.set(KotlinVersion.KOTLIN_2_0)
    }
}

tasks.withType<KotlinCompile>().configureEach {
    dependsOn(syncGmsTasksStubSources)
}

dependencies {
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.9.0")
}

publishing {
    publications {
        create<MavenPublication>("mavenJava") {
            from(components["java"])
            groupId = "dev.pyric"
            artifactId = "pyric-gms-tasks-stub"
            version = project.version.toString()
            pom {
                name.set("Pyric Pure-JVM GMS Tasks Stub")
                description.set("Pure-JVM com.google.android.gms.tasks stub for non-Android Kotlin consumers of dev.pyric:pyric-kt.")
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
