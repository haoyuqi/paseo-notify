ARG JENKINS_IMAGE=jenkins/jenkins:lts-jdk21
FROM ${JENKINS_IMAGE} AS jenkins
FROM mcr.microsoft.com/playwright:v1.61.1-noble

USER root
COPY --from=jenkins /opt/java/openjdk /opt/java/openjdk
COPY --from=jenkins /usr/share/jenkins/jenkins.war /usr/share/jenkins/jenkins.war

ENV JAVA_HOME=/opt/java/openjdk \
    PATH=/opt/java/openjdk/bin:$PATH \
    JENKINS_HOME=/var/jenkins_home \
    HOME=/home/jenkins

RUN --mount=type=bind,target=/src useradd --uid 1002 --create-home --home-dir /home/jenkins jenkins \
    && mkdir -p /var/jenkins_home/init.groovy.d /run/secrets /opt/paseo-jenkins \
    && npm install --prefix /opt/paseo-jenkins --offline --ignore-scripts --no-audit --no-fund /src/playwright-1.61.1.tgz /src/playwright-core-1.61.1.tgz \
    && chown -R jenkins:jenkins /var/jenkins_home /opt/paseo-jenkins /home/jenkins

COPY create-freestyle-job.groovy /var/jenkins_home/init.groovy.d/create-freestyle-job.groovy
COPY run-integration.sh notify-failure.sh synthetic-failure.cjs /opt/paseo-jenkins/
RUN chown jenkins:jenkins /var/jenkins_home/init.groovy.d/create-freestyle-job.groovy /opt/paseo-jenkins/*

USER jenkins
ENTRYPOINT ["java", "-Djenkins.install.runSetupWizard=false", "-jar", "/usr/share/jenkins/jenkins.war", "--httpPort=8080", "--httpListenAddress=127.0.0.1"]
