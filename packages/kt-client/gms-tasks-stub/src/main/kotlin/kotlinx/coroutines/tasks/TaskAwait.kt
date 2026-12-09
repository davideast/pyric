@file:JvmName("TasksKt")

package kotlinx.coroutines.tasks

import com.google.android.gms.tasks.Task
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

suspend fun <T> Task<T>.await(): T = suspendCancellableCoroutine { cont ->
    addOnCompleteListener { task ->
        val e = task.exception
        if (e == null) {
            if (task.isCanceled) {
                cont.cancel()
            } else {
                cont.resume(task.getResult())
            }
        } else {
            cont.resumeWithException(e)
        }
    }
}
