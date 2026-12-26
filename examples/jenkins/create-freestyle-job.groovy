import hudson.model.FreeStyleProject
import hudson.tasks.ArtifactArchiver
import hudson.tasks.Shell
import jenkins.model.Jenkins

def jenkins = Jenkins.get()
def name = 'paseo-notify-synthetic-failure'
if (jenkins.getItem(name) == null) {
  def job = jenkins.createProject(FreeStyleProject.class, name)
  job.getBuildersList().add(new Shell('bash /opt/paseo-jenkins/run-integration.sh'))
  job.getPublishersList().add(new ArtifactArchiver('jenkins-failure.png', '', false, false))
  job.save()
  job.scheduleBuild2(5)
}
