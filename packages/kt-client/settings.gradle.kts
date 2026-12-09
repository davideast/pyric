pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}


rootProject.name = "kt-client"
include(":gms-tasks-stub")
project(":gms-tasks-stub").projectDir = file("gms-tasks-stub")
include(":debug-compose")
project(":debug-compose").projectDir = file("debug-compose")
