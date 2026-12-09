package com.google.firebase.storage

import android.app.Activity
import com.google.android.gms.tasks.OnCanceledListener
import com.google.android.gms.tasks.OnCompleteListener
import com.google.android.gms.tasks.OnFailureListener
import com.google.android.gms.tasks.OnSuccessListener
import com.google.android.gms.tasks.Task
import java.util.concurrent.Executor

/**
 * Android overlay of [CancellableTask] implementing the [Activity]-scoped listener overloads
 * required by `com.google.android.gms:play-services-tasks`.
 */
abstract class CancellableTask<StateT> : Task<StateT>() {
    abstract override fun isCanceled(): Boolean
    abstract fun isInProgress(): Boolean
    abstract fun cancel(): Boolean

    @get:JvmName("inProgressProp")
    val isInProgress: Boolean
        get() = isInProgress()

    abstract fun addOnProgressListener(
        listener: OnProgressListener<in StateT>
    ): CancellableTask<StateT>

    abstract fun addOnProgressListener(
        executor: Executor,
        listener: OnProgressListener<in StateT>
    ): CancellableTask<StateT>

    override fun addOnSuccessListener(
        activity: Activity,
        listener: OnSuccessListener<in StateT>
    ): Task<StateT> = addOnSuccessListener(activityUiExecutor(activity), listener)

    override fun addOnFailureListener(
        activity: Activity,
        listener: OnFailureListener
    ): Task<StateT> = addOnFailureListener(activityUiExecutor(activity), listener)

    override fun addOnCompleteListener(
        activity: Activity,
        listener: OnCompleteListener<StateT>
    ): Task<StateT> = addOnCompleteListener(activityUiExecutor(activity), listener)

    override fun addOnCanceledListener(
        activity: Activity,
        listener: OnCanceledListener
    ): Task<StateT> = addOnCanceledListener(activityUiExecutor(activity), listener)

    private fun activityUiExecutor(activity: Activity): Executor = Executor { runnable ->
        if (!activity.isFinishing && !activity.isDestroyed) {
            activity.runOnUiThread {
                if (!activity.isFinishing && !activity.isDestroyed) {
                    runnable.run()
                }
            }
        }
    }
}
