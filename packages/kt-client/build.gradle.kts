plugins {
    `java-library`
    kotlin("jvm") version "2.1.20"
}

group = "dev.pyric"
version = "0.1.0"

repositories {
    google()
    mavenCentral()
}

dependencies {
    // Pure-JVM GMS Tasks & coroutine await stubs (Android AAR builds supply real play-services-tasks)
    api(project(":gms-tasks-stub"))

    // WebSocket Transport & Protocol
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // Kotlin Coroutines & Flow
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.9.0")

    // Test Harness (JUnit 5 & Coroutine Testing)
    testImplementation("org.junit.jupiter:junit-jupiter:5.10.2")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
}

java {
    sourceCompatibility = JavaVersion.VERSION_11
    targetCompatibility = JavaVersion.VERSION_11
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_11)
        languageVersion.set(org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_0)
        apiVersion.set(org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_0)
        // Compile against the Java 11 API too, so a newer JDK call fails here
        // rather than on an Android module's Java 11 or 17 test JVM.
        freeCompilerArgs.add("-Xjdk-release=11")
    }
}

tasks.test {
    useJUnitPlatform()
    testLogging {
        events("passed", "skipped", "failed")
        showStandardStreams = false
    }
}
